import { printQueued } from "../lib/print-queue.js";
import { randomUUID } from "node:crypto";
import { buildCancelTicket, buildGeneralTicket, buildKitchenTicket } from "@pizzaguys/escpos";
import { isLinePriceValid } from "@pizzaguys/fiscal";
import { edgeState, printers, tables } from "@pizzaguys/edge-db";
import { isHeldCourse } from "@pizzaguys/types";
import {
  authorizeDiscountSchema,
  callCourseSchema,
  releaseDessertSchema,
  setLinePriceSchema,
  stornoBatchSchema,
  stornoLineSchema,
  updateTableGuestsSchema,
  upsertOrderSchema,
} from "@pizzaguys/validators";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { PrintResult } from "@pizzaguys/hardware-bridge";
import { writeEdgeAudit } from "../lib/audit.js";
import { reportPrintFailures } from "../lib/print-alerts.js";
import {
  getCounterOrder,
  resolveTableContext,
} from "../lib/counter-order.js";
import { recordDayStorno } from "../lib/day-report-ledger.js";
import { getMenuSnapshot } from "../lib/provision.js";
import {
  bumpChargedGuests,
  clearTableOrders,
  consumeDiscountToken,
  createDiscountToken,
  getAnalyticSplit,
  getHeldCourses,
  getKdsSnapshot,
  getOrder,
  getOrderByTable,
  getRomanSplit,
  getSubmittedOrdersByTable,
  getTableRuntime,
  getUnionGuestTotal,
  applyGuestsByTable,
  markKitchenSent,
  markOrderSubmitted,
  recordKdsCancellation,
  rebuildKdsTicketsForOrder,
  releaseLock,
  requestLock,
  setLineUnitPrice,
  setTableFree,
  setTableOccupied,
  releaseDessertQueue,
  stornoLine,
  unionMemberIds,
  updateTableGuests,
  type OrderLine,
  type TableOrder,
  upsertOrder,
} from "../lib/runtime.js";
import { broadcastKdsUpdate } from "../lib/kds-broadcast.js";
import { CASH_SESSION_CLOSED, isCashSessionOpen } from "../lib/cash-session.js";
import { broadcast, broadcastTableStatus } from "../lib/ws-hub.js";
import { groupLinesByCenter, processCallCourse } from "../lib/call-course.js";
import { createWorkCenterResolver } from "../lib/work-center.js";
import { getActiveStaffById, verifyManagerPin } from "../lib/staff-auth.js";
import {
  checkVenueCapacity,
  parseGuestCount,
  effectiveCapacityForTable,
} from "../lib/table-capacity.js";


type MenuProduct = {
  id: string;
  categoryId: string;
  hold?: boolean;
  dessert?: boolean;
};

type MenuCategory = { id: string; hold?: boolean; dessert?: boolean };

type MenuSnapshot = {
  products?: MenuProduct[];
  categories?: MenuCategory[];
  settings?: { maxDiscountPercent?: number };
};

function variantLabels(line: OrderLine): string[] {
  return (line.variants ?? []).map((v) => (v.type === "REMOVE" ? `NO ${v.name}` : v.name));
}

function kitchenTicketTableLabel(
  edgeDb: FastifyInstance["edgeDb"],
  order: TableOrder,
): string {
  const labels = [
    ...new Set(
      order.lines
        .map((l) => l.forTableLabel?.trim())
        .filter((x): x is string => !!x && x.length > 0),
    ),
  ];
  if (labels.length === 1) return labels[0]!;
  return resolveOrderTableLabel(edgeDb, order.tableId);
}

function kitchenLineGuests(orderTableId: string, order: TableOrder): number {
  const forIds = [
    ...new Set(order.lines.map((l) => l.forTableId).filter((x): x is string => !!x)),
  ];
  if (forIds.length === 1) {
    const g = getTableRuntime(forIds[0]!).guests;
    if (g && g > 0) return g;
  }
  return getUnionGuestTotal(orderTableId) || 0;
}

function kitchenLineName(line: OrderLine): string {
  if (!line.forTableLabel) return line.name;
  const short = line.forTableLabel.replace(/^tavolo\s*/i, "").trim() || line.forTableLabel;
  return `[${short}] ${line.name}`;
}

function resolveOrderTableLabel(edgeDb: FastifyInstance["edgeDb"], tableId: string): string {
  return resolveTableContext(tableId, edgeDb)?.label ?? tableId;
}

function validateOrderLines(
  lines: OrderLine[],
  maxDiscount: number,
): { ok: true } | { ok: false; error: string } {
  for (const line of lines) {
    if (line.manualPrice) {
      if (line.unitPrice <= 0) {
        return { ok: false, error: `Prezzo non valido per ${line.name}` };
      }
    } else {
      const base = line.basePrice ?? line.unitPrice;
      const fiscalVariants = (line.variants ?? []).map((v) => ({
        type: v.type,
        priceDelta: v.priceDelta,
      }));
      if (!isLinePriceValid(base, fiscalVariants)) {
        return { ok: false, error: `Prezzo non valido per ${line.name}` };
      }
    }
    // 100% = omaggio: ammesso (sempre con token PIN), oltre il massimo della sede.
    if (line.discountPercent && line.discountPercent > maxDiscount && line.discountPercent < 100) {
      return { ok: false, error: `Sconto oltre il massimo (${maxDiscount}%)` };
    }
    if (line.discountPercent && line.discountPercent > 0 && !line.discountToken) {
      return { ok: false, error: "Sconto critico richiede autorizzazione PIN" };
    }
  }
  return { ok: true };
}

/**
 * Dopo uno storno già registrato (stornoLine): ticket ANNULLO al reparto del piatto,
 * registro storni del giorno, audit e aggiornamento KDS.
 */
async function printVoidedLine(
  app: FastifyInstance,
  params: {
    order: TableOrder;
    line: OrderLine;
    quantity: number;
    stornoBy: string;
    staffId: string;
    reason?: string;
    /** Storno multiplo: il ticket di annullo viene stampato una volta sola a fine ciclo. */
    skipPrint?: boolean;
  },
) {
  const { order, line, quantity: qty, stornoBy } = params;
  const tableLabel = resolveOrderTableLabel(app.edgeDb, order.tableId);
  const payload = buildCancelTicket({
    tableLabel,
    itemName: line.name,
    quantity: qty,
    operatorName: order.operatorName,
    authorizedBy: stornoBy,
  });
  // Annullo al reparto che ha ricevuto il piatto (prima andava sempre in Cucina)
  const workCenter = createWorkCenterResolver(app.edgeDb)(line.productId);
  const printer =
    app.edgeDb.select().from(printers).where(eq(printers.workCenter, workCenter)).get() ??
    app.edgeDb.select().from(printers).where(eq(printers.workCenter, "CUCINA")).get();
  // Dolce ancora in coda (X DOLCE non premuto): in cucina non è mai arrivato, quindi non serve
  // (e non deve uscire) un ticket di annullo. Resta registrato nel registro storni.
  const neverReachedKitchen = line.dessertDefer === true;
  const printResult: PrintResult = neverReachedKitchen || params.skipPrint
    ? { success: true, printerId: "nessuna" }
    : await printQueued(app.edgeDb, {
        kind: "ANNULLO",
        tableLabel: tableLabel,
        printerId: printer?.id ?? "printer-cucina",
        label: `storno-${line.id}`,
        payload: payload,
      });

  const value = Math.round(line.unitPrice * qty * 100) / 100;
  recordDayStorno(app.edgeDb, new Date().toISOString().slice(0, 10), {
    at: new Date().toISOString(),
    tableLabel,
    itemName: line.name,
    quantity: qty,
    amount: value,
    operatorName: stornoBy,
  });
  writeEdgeAudit(app.edgeDb, {
    staffId: params.staffId,
    operation: "ORDER_STORNO",
    severity: "WARNING",
    nextState: {
      orderId: order.id,
      tableId: order.tableId,
      lineId: line.id,
      itemName: line.name,
      quantity: qty,
      value,
      operatorId: order.operatorId,
      operatorName: order.operatorName,
      stornoBy,
      ...(params.reason ? { reason: params.reason } : {}),
    },
  });

  const updatedOrder = getOrder(order.id);
  if (updatedOrder) rebuildKdsTicketsForOrder(updatedOrder, tableLabel);
  const cancellation = recordKdsCancellation({
    tableLabel,
    course: line.course ?? 1,
    itemName: line.name,
    quantity: qty,
    cancelledAt: new Date().toISOString(),
  });
  broadcastKdsUpdate({ cancellation });

  const printWarnings = reportPrintFailures(
    app.edgeDb,
    "ANNULLO",
    tableLabel,
    neverReachedKitchen || params.skipPrint ? [] : [printResult],
  );
  return { printResult, printWarnings, cancellation, neverReachedKitchen };
}

export async function orderRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { tableId?: string } }>("/api/orders", async (req) => {
    if (req.query.tableId) {
      const draft = getOrderByTable(req.query.tableId);
      const submitted = getSubmittedOrdersByTable(req.query.tableId);
      return { draft: draft ?? null, submitted, heldCourses: getHeldCourses(req.query.tableId) };
    }
    return { draft: null, submitted: [], heldCourses: [] };
  });

  app.get("/api/kds/tickets", async () => getKdsSnapshot());

  app.get("/api/tables/live", async () => {
    const dbTables = app.edgeDb.select().from(tables).all();
    return dbTables.map((t) => {
      const runtime = getTableRuntime(t.id);
      let openedAt = runtime.openedAt ?? null;
      if (!openedAt && runtime.status !== "FREE") {
        const draft = getOrderByTable(t.id);
        const submitted = getSubmittedOrdersByTable(t.id);
        const times = [draft?.createdAt, ...submitted.map((o) => o.createdAt)].filter(
          Boolean,
        ) as string[];
        if (times.length) openedAt = times.sort()[0]!;
      }
      return {
        ...t,
        status: runtime.status,
        lockedBy: runtime.lockedBy,
        lockedByName: runtime.lockedByName,
        guests: runtime.guests,
        guestTotal: getUnionGuestTotal(t.id),
        tableCapacity: runtime.tableCapacity,
        linkedTableIds: runtime.linkedTableIds,
        mergedIntoTableId: runtime.mergedIntoTableId,
        openedAt,
        roomId: t.roomId,
      };
    });
  });

  app.patch<{ Params: { id: string } }>("/api/tables/:id/guests", async (req, reply) => {
    const parsed = updateTableGuestsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Dati non validi", details: parsed.error.flatten() });
    }

    const table = app.edgeDb.select().from(tables).where(eq(tables.id, req.params.id)).get();
    if (!table || table.isVirtual) {
      return reply.status(404).send({ error: "Tavolo non trovato" });
    }

    const operator = getActiveStaffById(app.edgeDb, parsed.data.operatorId);
    if (!operator) return reply.status(401).send({ error: "Operatore non valido" });

    const runtime = getTableRuntime(req.params.id);
    const isLinkedMember = !!runtime.mergedIntoTableId;
    if (runtime.status === "FREE" && !isLinkedMember) {
      return reply.status(409).send({ error: "Tavolo non aperto" });
    }

    const capacity = effectiveCapacityForTable(app.edgeDb, req.params.id);

    if (parsed.data.guestsByTable) {
      const hostId = runtime.mergedIntoTableId ?? req.params.id;
      const allowed = new Set(unionMemberIds(hostId));
      for (const memberId of Object.keys(parsed.data.guestsByTable)) {
        if (!allowed.has(memberId) && memberId !== req.params.id) {
          return reply.status(400).send({
            error: `Tavolo ${memberId} non fa parte del gruppo`,
          });
        }
      }
      applyGuestsByTable(parsed.data.guestsByTable);
    } else if (parsed.data.guests != null) {
      const guestsParsed = parseGuestCount(parsed.data.guests, capacity);
      if (!guestsParsed.ok) {
        return reply.status(400).send({ error: guestsParsed.error });
      }
      updateTableGuests(req.params.id, guestsParsed.guests!);
    }

    const updated = getTableRuntime(req.params.id);
    const hostId = updated.mergedIntoTableId ?? req.params.id;
    broadcastTableStatus(hostId, getTableRuntime(hostId).status);
    return {
      tableId: req.params.id,
      guests: updated.guests,
      guestTotal: getUnionGuestTotal(hostId),
      tableCapacity: updated.tableCapacity ?? table.defaultGuests,
      guestsByTable: Object.fromEntries(
        unionMemberIds(hostId).map((id) => [id, getTableRuntime(id).guests ?? 0]),
      ),
    };
  });

  app.post<{ Params: { id: string } }>("/api/tables/:id/lock", async (req, reply) => {
    const state = app.edgeDb.select().from(edgeState).where(sql`id = 1`).get();
    if (state?.status !== "ACTIVE") {
      return reply.status(503).send({ error: "Edge non provisionata" });
    }

    const table = app.edgeDb.select().from(tables).where(eq(tables.id, req.params.id)).get();
    const counter = getCounterOrder(req.params.id);
    if (!table && !counter) return reply.status(404).send({ error: "Tavolo non trovato" });

    const body = req.body as {
      operatorId?: string;
      operatorName?: string;
      overridePin?: string;
      guests?: number;
    };
    if (!body.operatorId || !body.operatorName) {
      return reply.status(400).send({ error: "operatorId e operatorName richiesti" });
    }

    let force = false;
    if (body.overridePin) {
      const manager = await verifyManagerPin(app.edgeDb, body.overridePin);
      if (!manager) return reply.status(401).send({ error: "PIN sblocco non valido" });
      force = true;
    }

    const guestsParsed = counter
      ? ({ ok: true as const, guests: undefined })
      : parseGuestCount(
          typeof body.guests === "number" ? body.guests : undefined,
          effectiveCapacityForTable(app.edgeDb, req.params.id),
        );
    if (!guestsParsed.ok) {
      return reply.status(400).send({ error: guestsParsed.error });
    }
    const guests = guestsParsed.guests;

    const result = requestLock(req.params.id, body.operatorId, body.operatorName, force, guests);
    if (!result.granted) {
      return reply.status(409).send({ error: result.reason ?? "Lock negato" });
    }

    const runtime = getTableRuntime(req.params.id);
    // LOCKED is excluded from totalActiveGuests — count these covers as additional.
    const venueCheck = checkVenueCapacity(app.edgeDb, getUnionGuestTotal(req.params.id));
    broadcast({
      type: "TABLE_LOCKED_BROADCAST",
      payload: {
        tableId: req.params.id,
        operatorId: body.operatorId,
        operatorName: body.operatorName,
        status: "LOCKED",
        guests: runtime.guests,
        guestTotal: getUnionGuestTotal(req.params.id),
      },
      timestamp: new Date().toISOString(),
      messageId: randomUUID(),
    });

    return {
      tableId: req.params.id,
      status: runtime.status,
      lockedBy: runtime.lockedBy,
      lockedByName: runtime.lockedByName,
      guests: runtime.guests,
      guestTotal: getUnionGuestTotal(req.params.id),
      tableCapacity: runtime.tableCapacity ?? table?.defaultGuests,
      linkedTableIds: runtime.linkedTableIds,
      openedAt: runtime.openedAt ?? null,
      venueCapacityWarning: venueCheck.ok ? null : venueCheck.warning,
    };
  });

  app.post<{ Params: { id: string } }>("/api/tables/:id/unlock", async (req, reply) => {
    const body = req.body as { operatorId?: string };
    if (!body.operatorId) {
      return reply.status(400).send({ error: "operatorId richiesto" });
    }

    const released = releaseLock(req.params.id, body.operatorId);
    if (!released) {
      return reply.status(409).send({ error: "Impossibile sbloccare il tavolo" });
    }

    const runtime = getTableRuntime(req.params.id);
    broadcastTableStatus(req.params.id, runtime.status);
    return { ok: true, status: runtime.status };
  });

  app.post("/api/staff/authorize-discount", async (req, reply) => {
    const parsed = authorizeDiscountSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Dati non validi", details: parsed.error.flatten() });
    }
    const manager = await verifyManagerPin(app.edgeDb, parsed.data.managerPin);
    if (!manager) return reply.status(401).send({ error: "PIN manager non valido" });

    const menu = getMenuSnapshot(app.edgeDb);
    const maxDiscount = (menu?.snapshot as MenuSnapshot | undefined)?.settings?.maxDiscountPercent ?? 20;
    if (parsed.data.discountPercent > maxDiscount) {
      return reply.status(400).send({ error: `Sconto massimo ${maxDiscount}%` });
    }

    const token = createDiscountToken(parsed.data.discountPercent);
    writeEdgeAudit(app.edgeDb, {
      staffId: manager.id,
      operation: "DISCOUNT_AUTHORIZED",
      severity: "WARNING",
      nextState: {
        discountPercent: parsed.data.discountPercent,
        authorizedBy: `${manager.firstName} ${manager.lastName}`,
      },
    });
    return { token, percent: parsed.data.discountPercent, authorizedBy: `${manager.firstName} ${manager.lastName}` };
  });

  app.post("/api/orders", async (req, reply) => {
    const parsed = upsertOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Dati non validi", details: parsed.error.flatten() });
    }

    const menu = getMenuSnapshot(app.edgeDb);
    const maxDiscount = (menu?.snapshot as MenuSnapshot | undefined)?.settings?.maxDiscountPercent ?? 20;

    const existing = getOrderByTable(parsed.data.tableId);
    const now = new Date().toISOString();
    const lines: OrderLine[] = parsed.data.lines.map((l) => ({
      id: l.id ?? randomUUID(),
      productId: l.productId,
      name: l.name,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      basePrice: l.basePrice,
      channel: l.channel,
      notes: l.notes,
      variants: l.variants,
      course: l.course,
      // Il HOLD dipende solo dalla portata: Ora parte subito, i Segue aspettano la Marcia.
      hold: isHeldCourse(l.course),
      dessertDefer: l.dessertDefer,
      discountPercent: l.discountPercent,
      discountToken: l.discountToken,
      forTableId: l.forTableId,
      forTableLabel: l.forTableLabel,
    }));

    const validation = validateOrderLines(lines, maxDiscount);
    if (!validation.ok) return reply.status(400).send({ error: validation.error });

    const order: TableOrder = {
      id: existing?.id ?? randomUUID(),
      tableId: parsed.data.tableId,
      operatorId: parsed.data.operatorId,
      operatorName: parsed.data.operatorName,
      channel: parsed.data.channel,
      lines,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    upsertOrder(order);
    return reply.status(existing ? 200 : 201).send(order);
  });

  app.post<{ Params: { id: string } }>("/api/orders/:id/submit", async (req, reply) => {
    let order = getOrder(req.params.id);
    if (!order) return reply.status(404).send({ error: "Ordine non trovato" });
    if (order.submittedAt) return reply.status(409).send({ error: "Ordine già inviato" });
    if (!isCashSessionOpen(app.edgeDb)) return reply.status(409).send(CASH_SESSION_CLOSED);

    const menu = getMenuSnapshot(app.edgeDb);
    const snapshot = menu?.snapshot as MenuSnapshot | undefined;
    const maxDiscount = snapshot?.settings?.maxDiscountPercent ?? 20;
    const validation = validateOrderLines(order.lines, maxDiscount);
    if (!validation.ok) return reply.status(400).send({ error: validation.error });

    for (const line of order.lines) {
      if (line.discountPercent && line.discountPercent > 0 && line.discountToken) {
        if (!consumeDiscountToken(line.discountToken, line.discountPercent)) {
          return reply.status(400).send({ error: "Token sconto non valido o già usato" });
        }
      }
    }

    // Dolci in coda (X DOLCE) solo se ordinati insieme al resto del pasto. Se l'invio contiene solo
    // dolci, o X DOLCE è già stato premuto su questo tavolo, partono subito: altrimenti il cameriere
    // vede "SPEDITO" ma in cucina non arriva nulla e il dolce non viene preparato.
    const hasDeferredDessert = order.lines.some((l) => l.dessertDefer);
    const hasOtherLines = order.lines.some((l) => !l.dessertDefer);
    const dessertAlreadyReleased = getTableRuntime(order.tableId).dessertReleasedAt != null;
    if (hasDeferredDessert && (!hasOtherLines || dessertAlreadyReleased)) {
      order = {
        ...order,
        lines: order.lines.map((l) =>
          l.dessertDefer ? { ...l, dessertDefer: false, course: 1, hold: false } : l,
        ),
      };
      upsertOrder(order);
    }

    const table = app.edgeDb.select().from(tables).where(eq(tables.id, order.tableId)).get();
    const counter = getCounterOrder(order.tableId);
    const guestCount = counter
      ? 1
      : kitchenLineGuests(order.tableId, order) ||
        getUnionGuestTotal(order.tableId) ||
        table?.defaultGuests ||
        2;
    const ticketTableLabel = kitchenTicketTableLabel(app.edgeDb, order);
    const printerList = app.edgeDb.select().from(printers).all();
    const resolveCenter = createWorkCenterResolver(app.edgeDb);

    const byCenter = new Map<string, OrderLine[]>();
    for (const line of order.lines) {
      const center = resolveCenter(line.productId);
      const group = byCenter.get(center) ?? [];
      group.push(line);
      byCenter.set(center, group);
    }

    const toTicketLine = (l: OrderLine) => ({
      name: kitchenLineName(l),
      quantity: l.quantity,
      variants: variantLabels(l),
      notes: l.notes,
      course: l.course,
      hold: l.hold,
    });

    const printResults = [];
    const generalSections = [];
    for (const [center, lines] of byCenter) {
      const activeLines = lines.filter((l) => !l.dessertDefer);
      if (activeLines.length === 0) continue;
      const printer = printerList.find((p) => p.workCenter === center && p.enabled);
      const hold = activeLines.some((l) => l.hold);
      const ticketLines = activeLines.map(toTicketLine);
      generalSections.push({ workCenter: center, lines: ticketLines });
      const payload = buildKitchenTicket({
        workCenter: center,
        tableLabel: ticketTableLabel,
        guests: guestCount,
        operatorName: order.operatorName,
        hold,
        lines: ticketLines,
      });
      const result = await printQueued(app.edgeDb, {
        kind: "COMANDA",
        tableLabel: ticketTableLabel,
        printerId: printer?.id ?? center.toLowerCase(),
        label: order.id,
        payload: payload,
      });
      printResults.push(result);
    }

    // Comanda generale sulla stampante Bar: tutto l'invio diviso per reparto.
    // Se l'invio è solo Bar sarebbe un doppione della comanda di reparto.
    if (generalSections.some((s) => s.workCenter !== "BAR")) {
      const barPrinter = printerList.find((p) => p.workCenter === "BAR" && p.enabled);
      const sectionOrder = ["BAR", "CUCINA", "PIZZERIA", "CHEF"];
      const rank = (c: string) => (sectionOrder.includes(c) ? sectionOrder.indexOf(c) : sectionOrder.length);
      const payload = buildGeneralTicket({
        tableLabel: ticketTableLabel,
        guests: guestCount,
        operatorName: order.operatorName,
        sections: generalSections.sort((a, b) => rank(a.workCenter) - rank(b.workCenter)),
      });
      const result = await printQueued(app.edgeDb, {
        kind: "COMANDA",
        tableLabel: ticketTableLabel,
        printerId: barPrinter?.id ?? "bar",
        label: `${order.id}-generale`,
        payload: payload,
      });
      printResults.push(result);
    }

    markOrderSubmitted(order.id);
    markKitchenSent(order.tableId);
    rebuildKdsTicketsForOrder(getOrder(order.id)!, ticketTableLabel);
    broadcastKdsUpdate();
    setTableOccupied(order.tableId);
    // Chi ha appena inviato l'ordine resta in controllo del tavolo: evita che
    // ricompaia il banner "Prendi" per lo stesso operatore subito dopo SPEDITO.
    requestLock(order.tableId, order.operatorId, order.operatorName, true);
    broadcast({
      type: "TABLE_LOCKED_BROADCAST",
      payload: {
        tableId: order.tableId,
        operatorId: order.operatorId,
        operatorName: order.operatorName,
        status: "LOCKED",
        guests: getTableRuntime(order.tableId).guests,
        guestTotal: getUnionGuestTotal(order.tableId),
      },
      timestamp: new Date().toISOString(),
      messageId: randomUUID(),
    });
    for (const memberId of unionMemberIds(order.tableId)) {
      const g = getTableRuntime(memberId).guests;
      if (g && g > 0) bumpChargedGuests(memberId, g);
    }

    const printWarnings = reportPrintFailures(app.edgeDb, "COMANDA", ticketTableLabel, printResults);

    return {
      ok: true,
      printResults,
      printWarnings,
      kdsTickets: getKdsSnapshot().tickets,
      orderId: order.id,
      tableId: order.tableId,
      tableLabel: ticketTableLabel,
    };
  });

  app.post<{ Params: { id: string } }>("/api/orders/:id/storno", async (req, reply) => {
    const parsed = stornoLineSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Dati non validi", details: parsed.error.flatten() });
    }

    const operator = getActiveStaffById(app.edgeDb, parsed.data.operatorId);
    if (!operator) return reply.status(401).send({ error: "Operatore non valido" });

    const order = getOrder(req.params.id);
    if (!order) return reply.status(404).send({ error: "Ordine non trovato" });

    const result = stornoLine(req.params.id, parsed.data.lineId, parsed.data.quantity);
    if (!result.ok) return reply.status(400).send({ error: result.error });

    const line = order.lines.find((l) => l.id === parsed.data.lineId);
    if (!line) return reply.status(404).send({ error: "Riga non trovata" });

    const qty = parsed.data.quantity ?? line.quantity - (line.voidedQuantity ?? 0);
    const { printResult, printWarnings, cancellation } = await printVoidedLine(app, {
      order,
      line,
      quantity: qty,
      stornoBy: parsed.data.operatorName.trim(),
      staffId: operator.id,
    });
    return { ok: true, line: result.line, printResult, printWarnings, cancellation };
  });

  /**
   * Storno di più piatti già inviati (selezione multipla in comanda). Ogni riga viene stornata per
   * intero; i piatti già pagati con uno split analitico vengono saltati e segnalati. Un solo ticket
   * ANNULLO per reparto con tutti i piatti.
   */
  app.post("/api/orders/storno-batch", async (req, reply) => {
    const parsed = stornoBatchSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Dati non validi", details: parsed.error.flatten() });
    }
    const operator = getActiveStaffById(app.edgeDb, parsed.data.operatorId);
    if (!operator) return reply.status(401).send({ error: "Operatore non valido" });

    const stornoBy = parsed.data.operatorName.trim();
    const resolveCenter = createWorkCenterResolver(app.edgeDb);
    const voided: Array<{ orderId: string; lineId: string; quantity: number }> = [];
    const skipped: Array<{ lineId: string; name?: string; error: string }> = [];
    const toPrint = new Map<string, { tableLabel: string; items: Array<{ name: string; quantity: number }>; order: TableOrder }>();
    const printWarnings: string[] = [];

    for (const target of parsed.data.lines) {
      const order = getOrder(target.orderId);
      const line = order?.lines.find((l) => l.id === target.lineId);
      if (!order || !line) {
        skipped.push({ lineId: target.lineId, error: "Riga non trovata" });
        continue;
      }
      const qty = line.quantity - (line.voidedQuantity ?? 0);
      const result = stornoLine(order.id, line.id, qty);
      if (!result.ok) {
        skipped.push({ lineId: line.id, name: line.name, error: result.error ?? "Storno non riuscito" });
        continue;
      }
      const done = await printVoidedLine(app, {
        order,
        line,
        quantity: qty,
        stornoBy,
        staffId: operator.id,
        skipPrint: true,
      });
      voided.push({ orderId: order.id, lineId: line.id, quantity: qty });
      if (!done.neverReachedKitchen) {
        const center = resolveCenter(line.productId);
        const entry = toPrint.get(center) ?? {
          tableLabel: resolveOrderTableLabel(app.edgeDb, order.tableId),
          items: [],
          order,
        };
        entry.items.push({ name: line.name, quantity: qty });
        toPrint.set(center, entry);
      }
    }

    const printerList = app.edgeDb.select().from(printers).all();
    const printResults: PrintResult[] = [];
    for (const [center, entry] of toPrint) {
      const printer =
        printerList.find((p) => p.workCenter === center && p.enabled) ??
        printerList.find((p) => p.workCenter === "CUCINA");
      const payload = buildCancelTicket({
        tableLabel: entry.tableLabel,
        itemName: "",
        quantity: 0,
        items: entry.items,
        operatorName: entry.order.operatorName,
        authorizedBy: stornoBy,
      });
      const result = await printQueued(app.edgeDb, {
        kind: "ANNULLO",
        tableLabel: entry.tableLabel,
        printerId: printer?.id ?? "printer-cucina",
        label: `storno-batch-${randomUUID()}`,
        payload,
      });
      printResults.push(result);
      printWarnings.push(...reportPrintFailures(app.edgeDb, "ANNULLO", entry.tableLabel, [result]));
    }

    if (voided.length === 0) {
      return reply.status(400).send({ error: skipped[0]?.error ?? "Nessun piatto stornato", skipped });
    }
    return { ok: true, voided, skipped, printResults, printWarnings };
  });

  /**
   * Chiude un tavolo senza incasso (es. aperto per errore o per una dimostrazione), solo da
   * cassa con PIN responsabile. I piatti già inviati vengono stornati e stampano l'annullo al
   * reparto; la bozza non inviata viene scartata; coperti e tavolo tornano liberi.
   */
  app.post<{ Params: { id: string } }>("/api/tables/:id/close-without-payment", async (req, reply) => {
    const body = req.body as { operatorId?: string; operatorName?: string; managerPin?: string };
    if (!body.operatorId || !body.managerPin) {
      return reply.status(400).send({ error: "operatorId e PIN responsabile richiesti" });
    }
    const operator = getActiveStaffById(app.edgeDb, body.operatorId);
    if (!operator) return reply.status(401).send({ error: "Operatore non valido" });
    const manager = await verifyManagerPin(app.edgeDb, body.managerPin);
    if (!manager) return reply.status(401).send({ error: "PIN responsabile non valido" });

    const tableId = req.params.id;
    const roman = getRomanSplit(tableId);
    const analytic = getAnalyticSplit(tableId);
    if ((roman && roman.paidShares > 0) || analytic?.checks.some((c) => c.paid)) {
      return reply.status(409).send({
        error: "Il conto è già stato pagato in parte: completa l'incasso invece di chiudere il tavolo",
      });
    }

    const stornoBy = `${manager.firstName} ${manager.lastName}`;
    const voided: Array<{ itemName: string; quantity: number }> = [];
    const printWarnings: string[] = [];
    for (const order of getSubmittedOrdersByTable(tableId)) {
      for (const line of order.lines) {
        const qty = line.quantity - (line.voidedQuantity ?? 0);
        if (qty <= 0) continue;
        const current = getOrder(order.id) ?? order;
        const result = stornoLine(order.id, line.id, qty);
        if (!result.ok) continue;
        const printed = await printVoidedLine(app, {
          order: current,
          line,
          quantity: qty,
          stornoBy,
          staffId: manager.id,
          reason: "Chiusura tavolo senza incasso",
        });
        voided.push({ itemName: line.name, quantity: qty });
        printWarnings.push(...printed.printWarnings);
      }
    }

    const tableLabel = resolveOrderTableLabel(app.edgeDb, tableId);
    clearTableOrders(tableId);
    setTableFree(tableId);
    broadcastTableStatus(tableId, getTableRuntime(tableId).status);
    writeEdgeAudit(app.edgeDb, {
      staffId: manager.id,
      operation: "TABLE_CLOSED_WITHOUT_PAYMENT",
      severity: "WARNING",
      nextState: {
        tableId,
        tableLabel,
        voided,
        requestedBy: `${operator.firstName} ${operator.lastName}`,
        authorizedBy: stornoBy,
      },
    });
    return { ok: true, tableId, voided, printWarnings };
  });

  /**
   * Copia di tutta la comanda del tavolo per la cassa (F14): un ticket "RISTAMPA — COPIA
   * CASSA" sulla stampante Bar, diviso per reparto. Non va ai reparti né al KDS.
   */
  app.post<{ Params: { id: string } }>("/api/tables/:id/reprint-comanda", async (req, reply) => {
    const body = (req.body ?? {}) as { operatorName?: string };
    const tableId = req.params.id;
    const submitted = getSubmittedOrdersByTable(tableId);
    const resolveCenter = createWorkCenterResolver(app.edgeDb);
    type TicketLine = {
      name: string;
      quantity: number;
      variants: string[];
      notes?: string;
      course?: number;
      hold?: boolean;
    };
    const byCenter = new Map<string, TicketLine[]>();
    for (const order of submitted) {
      for (const line of order.lines) {
        const qty = line.quantity - (line.voidedQuantity ?? 0);
        if (qty <= 0) continue;
        const center = resolveCenter(line.productId);
        byCenter.set(center, [
          ...(byCenter.get(center) ?? []),
          {
            name: kitchenLineName(line),
            quantity: qty,
            variants: variantLabels(line),
            notes: line.notes,
            course: line.course,
            hold: false,
          },
        ]);
      }
    }
    if (byCenter.size === 0) return reply.status(400).send({ error: "Nessun piatto inviato da ristampare" });

    const sectionOrder = ["BAR", "CUCINA", "PIZZERIA", "CHEF"];
    const rank = (c: string) => (sectionOrder.includes(c) ? sectionOrder.indexOf(c) : sectionOrder.length);
    const sections = [...byCenter.entries()]
      .map(([workCenter, lines]) => ({ workCenter, lines }))
      .sort((a, b) => rank(a.workCenter) - rank(b.workCenter));
    const runtime = getTableRuntime(tableId);
    const table = app.edgeDb.select().from(tables).where(eq(tables.id, tableId)).get();
    const tableLabel = resolveOrderTableLabel(app.edgeDb, tableId);
    const payload = buildGeneralTicket({
      tableLabel,
      guests: runtime.guests ?? table?.defaultGuests ?? 0,
      operatorName: body.operatorName?.trim() || submitted[0]?.operatorName || "Cassa",
      sections,
      reprint: true,
      title: "COPIA CASSA",
    });
    const printerList = app.edgeDb.select().from(printers).all();
    const barPrinter =
      printerList.find((p) => p.workCenter === "BAR" && p.enabled) ?? printerList.find((p) => p.enabled);
    const printResult = await printQueued(app.edgeDb, {
      kind: "COPIA_CASSA",
      tableLabel: tableLabel,
      printerId: barPrinter?.id ?? "bar",
      label: `copia-cassa-${tableId}-${Date.now()}`,
      payload: payload,
    });
    const printWarnings = reportPrintFailures(app.edgeDb, "COMANDA", tableLabel, [printResult]);
    return { ok: printResult.success, printWarnings };
  });

  app.post("/api/orders/line-price", async (req, reply) => {
    const parsed = setLinePriceSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Dati non validi", details: parsed.error.flatten() });
    }

    const operator = getActiveStaffById(app.edgeDb, parsed.data.operatorId);
    if (!operator) return reply.status(401).send({ error: "Operatore non valido" });

    const ctx = resolveTableContext(parsed.data.tableId, app.edgeDb);
    if (!ctx) return reply.status(404).send({ error: "Tavolo non trovato" });

    const result = setLineUnitPrice(
      parsed.data.tableId,
      parsed.data.lineId,
      parsed.data.unitPrice,
      {
        basePrice: parsed.data.basePrice,
        variants: parsed.data.variants,
      },
    );
    if (!result.ok) return reply.status(400).send({ error: result.error });

    writeEdgeAudit(app.edgeDb, {
      staffId: operator.id,
      operation: "ORDER_LINE_PRICE",
      severity: "INFO",
      nextState: {
        tableId: parsed.data.tableId,
        lineId: parsed.data.lineId,
        unitPrice: parsed.data.unitPrice,
        basePrice: parsed.data.basePrice,
        variants: parsed.data.variants,
        operatorName: parsed.data.operatorName.trim(),
        orderId: result.orderId,
      },
    });

    return { ok: true, line: result.line };
  });

  app.post("/api/orders/call-course", async (req, reply) => {
    const parsed = callCourseSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Dati non validi", details: parsed.error.flatten() });
    }
    const result = await processCallCourse(app, parsed.data.tableId, parsed.data.course);
    return result;
  });

  app.post("/api/orders/release-dessert", async (req, reply) => {
    const parsed = releaseDessertSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Dati non validi", details: parsed.error.flatten() });
    }

    const table = app.edgeDb.select().from(tables).where(eq(tables.id, parsed.data.tableId)).get();
    const guestCount = getUnionGuestTotal(parsed.data.tableId) || table?.defaultGuests || 2;
    const released = releaseDessertQueue(parsed.data.tableId);
    if (released.length > 0) markKitchenSent(parsed.data.tableId);
    const printResults: PrintResult[] = [];

    const printerList = app.edgeDb.select().from(printers).all();
    const resolveCenter = createWorkCenterResolver(app.edgeDb);

    for (const ticket of released) {
      const byCenter = groupLinesByCenter([ticket], resolveCenter);
      for (const [center, lines] of byCenter) {
        const printer = printerList.find((p) => p.workCenter === center && p.enabled);
        const payload = buildKitchenTicket({
          workCenter: center,
          tableLabel: resolveOrderTableLabel(app.edgeDb, parsed.data.tableId),
          guests: guestCount,
          operatorName: "X DOLCE",
          lines,
        });
        printResults.push(
          await printQueued(app.edgeDb, {
            kind: "DOLCI",
            tableLabel: resolveOrderTableLabel(app.edgeDb, parsed.data.tableId),
            printerId: printer?.id ?? center.toLowerCase(),
            label: ticket.id,
            payload: payload,
          }),
        );
      }
    }

    const printWarnings = reportPrintFailures(
      app.edgeDb,
      "DOLCI",
      resolveOrderTableLabel(app.edgeDb, parsed.data.tableId),
      printResults,
    );
    return { ok: true, released, printResults, printWarnings };
  });
}
