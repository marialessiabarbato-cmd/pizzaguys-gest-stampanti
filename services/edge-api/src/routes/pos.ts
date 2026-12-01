import { printQueued } from "../lib/print-queue.js";
import { randomUUID } from "node:crypto";
import { buildPrebillTicket } from "@pizzaguys/escpos";
import { edgeState, printers, tables } from "@pizzaguys/edge-db";
import { isHeldCourse } from "@pizzaguys/types";
import {
  analyticSplitSchema,
  applyPosDiscountSchema,
  applyTableDiscountPresetSchema,
  counterSaleSchema,
  createCounterOrderSchema,
  payTableSchema,
  romanSplitSchema,
} from "@pizzaguys/validators";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import {
  buildOpenTablesSnapshot,
  deriveLastKitchenAt,
  elapsedMinutes,
  formatElapsed,
} from "../lib/open-tables.js";
import { writeEdgeAudit } from "../lib/audit.js";
import { consolidateBillForTable } from "../lib/cover-charge.js";
import {
  counterOrderLabel,
  createCounterOrder,
  formatScheduledTime,
  getCounterOrder,
  listCounterOrders,
  removeCounterOrder,
  resolveTableContext,
} from "../lib/counter-order.js";
import { executeTablePayment } from "../lib/payment.js";
import { reportPrintFailures } from "../lib/print-alerts.js";
import { getMenuSnapshot } from "../lib/provision.js";
import {
  clearTableOrders,
  consumeDiscountToken,
  createDiscountToken,
  clearPendingReceipt,
  confirmPendingReceiptIssued,
  getAnalyticSplit,
  getPendingReceipt,
  listPendingReceipts,
  getOrderByTable,
  getPendingPaymentRequests,
  getRomanSplit,
  getTableRuntime,
  hasActiveSplit,
  markOrderSubmitted,
  rejectPaymentRequest,
  setBillRequested,
  startAnalyticSplit,
  startRomanSplit,
  updateAnalyticSplit,
  type OrderLine,
  type TableOrder,
  upsertOrder,
  applyLineDiscount,
  applyTableDiscount,
  cancelActiveSplit,
  clearTableDiscounts,
  setTableCoverWaived,
  setTableDiscountAmount,
} from "../lib/runtime.js";
import { DISCOUNT_LINE_ID, resolveAssignedLineIds } from "../lib/bill.js";
import { verifyManagerPin } from "../lib/staff-auth.js";
import { CASH_SESSION_CLOSED, isCashSessionOpen } from "../lib/cash-session.js";
import { broadcast, broadcastTableStatus } from "../lib/ws-hub.js";


type MenuSnapshot = {
  settings?: { maxDiscountPercent?: number; pinDiscountThresholdPercent?: number };
};

const DEFAULT_PIN_DISCOUNT_THRESHOLD = 10;

function findVirtualTable(
  db: FastifyInstance["edgeDb"],
  channel: "TAKEAWAY" | "DELIVERY",
) {
  const virtualType = channel === "TAKEAWAY" ? "ASPORTO" : "DELIVERY";
  return db
    .select()
    .from(tables)
    .where(eq(tables.virtualType, virtualType))
    .get();
}

export async function posRoutes(app: FastifyInstance) {
  app.get<{
    Querystring: { roomId?: string; operatorId?: string };
  }>("/api/pos/open-tables", async (req) =>
    buildOpenTablesSnapshot(app.edgeDb, {
      filters: {
        roomId: req.query.roomId,
        operatorId: req.query.operatorId,
      },
    }),
  );

  app.get("/api/pos/payment-requests", async () => getPendingPaymentRequests());

  app.get<{ Querystring: { channel?: "TAKEAWAY" | "DELIVERY" } }>(
    "/api/pos/counter-orders",
    async (req) => {
      const orders = listCounterOrders({
        channel: req.query.channel,
        activeOnly: true,
      });
      return orders.map((order) => {
        const bill = consolidateBillForTable(app.edgeDb, order.id);
        const runtime = getTableRuntime(order.id);
        const kitchenAt = deriveLastKitchenAt(runtime, order.id);
        return {
          ...order,
          label: counterOrderLabel(order),
          scheduledLabel: formatScheduledTime(order),
          status: runtime.status,
          total: bill.total,
          lineCount: bill.lines.length,
          openedElapsed: formatElapsed(order.createdAt),
          kitchenElapsed: formatElapsed(kitchenAt),
          kitchenMinutes: elapsedMinutes(kitchenAt),
        };
      });
    },
  );

  app.post("/api/pos/counter-orders", async (req, reply) => {
    if (!isCashSessionOpen(app.edgeDb)) return reply.status(409).send(CASH_SESSION_CLOSED);
    const parsed = createCounterOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Dati non validi", details: parsed.error.flatten() });
    }

    const order = createCounterOrder({
      channel: parsed.data.channel,
      customerName: parsed.data.customerName,
      phone: parsed.data.phone,
      address: parsed.data.address,
      notes: parsed.data.notes,
      broker: parsed.data.broker,
      platformOrderNumber: parsed.data.platformOrderNumber,
      asap: parsed.data.asap,
      scheduledAt: parsed.data.scheduledAt,
    });

    broadcastTableStatus(order.id, "OCCUPIED");

    return reply.status(201).send({
      ok: true,
      order: {
        ...order,
        label: counterOrderLabel(order),
        scheduledLabel: formatScheduledTime(order),
        virtualType: order.channel === "TAKEAWAY" ? "ASPORTO" : "DELIVERY",
      },
    });
  });

  /** Annulla asporto/delivery non pagato (svuota eventuali righe e libera il slot). */
  app.delete<{ Params: { id: string } }>("/api/pos/counter-orders/:id", async (req, reply) => {
    const order = getCounterOrder(req.params.id);
    if (!order) return reply.status(404).send({ error: "Ordine non trovato" });
    if (order.paidAt) return reply.status(409).send({ error: "Ordine già pagato" });

    clearTableOrders(req.params.id);
    removeCounterOrder(req.params.id);
    broadcastTableStatus(req.params.id, "FREE");

    return { ok: true, id: req.params.id };
  });

  app.get<{ Params: { id: string } }>("/api/pos/tables/:id/bill", async (req, reply) => {
    const ctx = resolveTableContext(req.params.id, app.edgeDb);
    if (!ctx) return reply.status(404).send({ error: "Tavolo non trovato" });

    const bill = consolidateBillForTable(app.edgeDb, req.params.id);
    const counter = getCounterOrder(req.params.id);
    return {
      ...bill,
      tableLabel: ctx.label,
      isVirtual: ctx.isVirtual,
      virtualType: ctx.virtualType,
      counterOrder: counter
        ? {
            displayNumber: counter.displayNumber,
            customerName: counter.customerName,
            phone: counter.phone,
            address: counter.address,
            notes: counter.notes,
            broker: counter.broker,
            platformOrderNumber: counter.platformOrderNumber,
            asap: counter.asap,
            scheduledAt: counter.scheduledAt,
            scheduledLabel: formatScheduledTime(counter),
          }
        : undefined,
    };
  });

  app.post<{ Params: { id: string } }>("/api/pos/tables/:id/discount", async (req, reply) => {
    const parsed = applyPosDiscountSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Dati non validi", details: parsed.error.flatten() });
    }

    const ctx = resolveTableContext(req.params.id, app.edgeDb);
    if (!ctx) return reply.status(404).send({ error: "Tavolo non trovato" });

    const menu = getMenuSnapshot(app.edgeDb);
    const settings = (menu?.snapshot as MenuSnapshot | undefined)?.settings;
    const maxDiscount = settings?.maxDiscountPercent ?? 20;
    const pinThreshold = settings?.pinDiscountThresholdPercent ?? DEFAULT_PIN_DISCOUNT_THRESHOLD;

    // 100% = omaggio: sempre ammesso, ma solo con PIN responsabile.
    const isFullDiscount = parsed.data.discountPercent >= 100;
    if (parsed.data.discountPercent > maxDiscount && !isFullDiscount) {
      return reply.status(400).send({ error: `Sconto massimo ${maxDiscount}%` });
    }

    const needsPin = parsed.data.discountPercent > pinThreshold || isFullDiscount;
    let authorizedBy: string | undefined;

    if (needsPin) {
      if (!parsed.data.managerPin) {
        return reply.status(401).send({ error: "PIN manager richiesto per questo sconto" });
      }
      const manager = await verifyManagerPin(app.edgeDb, parsed.data.managerPin);
      if (!manager) return reply.status(401).send({ error: "PIN manager non valido" });
      authorizedBy = `${manager.firstName} ${manager.lastName}`;
    }

    const token = needsPin ? createDiscountToken(parsed.data.discountPercent) : undefined;
    const result = applyLineDiscount(
      req.params.id,
      parsed.data.lineId,
      parsed.data.discountPercent,
      token,
    );
    if (!result.ok) return reply.status(404).send({ error: result.error });

    if (token && !consumeDiscountToken(token, parsed.data.discountPercent)) {
      return reply.status(500).send({ error: "Errore token sconto" });
    }

    const bill = consolidateBillForTable(app.edgeDb,req.params.id);
    if (needsPin && parsed.data.managerPin) {
      const manager = await verifyManagerPin(app.edgeDb, parsed.data.managerPin);
      if (manager) {
        writeEdgeAudit(app.edgeDb, {
          staffId: manager.id,
          operation: "POS_DISCOUNT_APPLIED",
          severity: "WARNING",
          nextState: {
            tableId: req.params.id,
            lineId: parsed.data.lineId,
            discountPercent: parsed.data.discountPercent,
            authorizedBy,
          },
        });
      }
    }
    return {
      ok: true,
      bill,
      authorizedBy,
    };
  });

  app.post<{ Params: { id: string } }>("/api/pos/tables/:id/discount-preset", async (req, reply) => {
    const parsed = applyTableDiscountPresetSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Dati non validi", details: parsed.error.flatten() });
    }

    const ctx = resolveTableContext(req.params.id, app.edgeDb);
    if (!ctx) return reply.status(404).send({ error: "Tavolo non trovato" });

    const menu = getMenuSnapshot(app.edgeDb);
    const settings = (menu?.snapshot as MenuSnapshot | undefined)?.settings;
    const maxDiscount = settings?.maxDiscountPercent ?? 20;
    const pinThreshold = settings?.pinDiscountThresholdPercent ?? DEFAULT_PIN_DISCOUNT_THRESHOLD;

    const isFullDiscount = parsed.data.percent >= 100;
    if (parsed.data.percent > maxDiscount && !isFullDiscount) {
      return reply.status(400).send({ error: `Sconto massimo ${maxDiscount}%` });
    }

    const needsPin = parsed.data.percent > pinThreshold || isFullDiscount;
    let authorizedBy: string | undefined;

    if (needsPin) {
      if (!parsed.data.managerPin) {
        return reply.status(401).send({ error: "PIN manager richiesto per questo sconto" });
      }
      const manager = await verifyManagerPin(app.edgeDb, parsed.data.managerPin);
      if (!manager) return reply.status(401).send({ error: "PIN manager non valido" });
      authorizedBy = `${manager.firstName} ${manager.lastName}`;
    }

    const token = needsPin ? createDiscountToken(parsed.data.percent) : undefined;
    const result = applyTableDiscount(
      req.params.id,
      parsed.data.percent,
      token,
      parsed.data.presetLabel,
    );
    if (!result.ok) return reply.status(400).send({ error: result.error });

    // Sconto 100% = tavolo in omaggio: anche il coperto non si paga (si ripristina annullando lo sconto).
    if (isFullDiscount) setTableCoverWaived(req.params.id, true);

    if (token && !consumeDiscountToken(token, parsed.data.percent)) {
      return reply.status(500).send({ error: "Errore token sconto" });
    }

    if (needsPin && parsed.data.managerPin) {
      const manager = await verifyManagerPin(app.edgeDb, parsed.data.managerPin);
      if (manager) {
        writeEdgeAudit(app.edgeDb, {
          staffId: manager.id,
          operation: "POS_DISCOUNT_PRESET_APPLIED",
          severity: "WARNING",
          nextState: {
            tableId: req.params.id,
            presetId: parsed.data.presetId,
            presetLabel: parsed.data.presetLabel,
            discountPercent: parsed.data.percent,
            updatedLines: result.updatedLines,
            authorizedBy,
          },
        });
      }
    }

    return {
      ok: true,
      bill: consolidateBillForTable(app.edgeDb, req.params.id),
      updatedLines: result.updatedLines,
      authorizedBy,
    };
  });

  /** Sconto libero in euro sul conto (F12): sempre con PIN responsabile. amount 0 lo toglie. */
  app.post<{ Params: { id: string } }>("/api/pos/tables/:id/discount-amount", async (req, reply) => {
    const body = req.body as { amount?: number; managerPin?: string };
    const amount = Math.round(Number(body.amount) * 100) / 100;
    if (!Number.isFinite(amount) || amount < 0) {
      return reply.status(400).send({ error: "Importo sconto non valido" });
    }
    if (!body.managerPin) return reply.status(401).send({ error: "PIN manager richiesto per lo sconto in euro" });
    const ctx = resolveTableContext(req.params.id, app.edgeDb);
    if (!ctx) return reply.status(404).send({ error: "Tavolo non trovato" });
    const manager = await verifyManagerPin(app.edgeDb, body.managerPin);
    if (!manager) return reply.status(401).send({ error: "PIN manager non valido" });

    const before = consolidateBillForTable(app.edgeDb, req.params.id);
    const grossTotal = Math.round(
      before.lines.filter((l) => l.id !== DISCOUNT_LINE_ID).reduce((s, l) => s + l.lineTotal, 0) * 100,
    ) / 100;
    if (amount > grossTotal) {
      return reply.status(400).send({ error: `Lo sconto supera il conto (€ ${grossTotal.toFixed(2)})` });
    }
    const authorizedBy = `${manager.firstName} ${manager.lastName}`;
    setTableDiscountAmount(req.params.id, amount, authorizedBy);
    writeEdgeAudit(app.edgeDb, {
      staffId: manager.id,
      operation: "POS_DISCOUNT_AMOUNT_APPLIED",
      severity: "WARNING",
      nextState: { tableId: req.params.id, amount, authorizedBy },
    });
    return { ok: true, bill: consolidateBillForTable(app.edgeDb, req.params.id), authorizedBy };
  });

  /** Togli / rimetti i coperti dal conto (F12): sempre con PIN responsabile. */
  app.post<{ Params: { id: string } }>("/api/pos/tables/:id/cover-waive", async (req, reply) => {
    const body = req.body as { waived?: boolean; managerPin?: string };
    if (!body.managerPin) return reply.status(401).send({ error: "PIN manager richiesto per togliere i coperti" });
    const ctx = resolveTableContext(req.params.id, app.edgeDb);
    if (!ctx) return reply.status(404).send({ error: "Tavolo non trovato" });
    const manager = await verifyManagerPin(app.edgeDb, body.managerPin);
    if (!manager) return reply.status(401).send({ error: "PIN manager non valido" });
    const waived = body.waived !== false;
    setTableCoverWaived(req.params.id, waived);
    writeEdgeAudit(app.edgeDb, {
      staffId: manager.id,
      operation: waived ? "POS_COVER_WAIVED" : "POS_COVER_RESTORED",
      severity: "WARNING",
      nextState: { tableId: req.params.id, authorizedBy: `${manager.firstName} ${manager.lastName}` },
    });
    return { ok: true, bill: consolidateBillForTable(app.edgeDb, req.params.id) };
  });

  app.post<{ Params: { id: string } }>("/api/pos/tables/:id/discount-clear", async (req, reply) => {
    const ctx = resolveTableContext(req.params.id, app.edgeDb);
    if (!ctx) return reply.status(404).send({ error: "Tavolo non trovato" });

    const result = clearTableDiscounts(req.params.id);
    if (!result.ok) return reply.status(400).send({ error: result.error });

    return {
      ok: true,
      bill: consolidateBillForTable(app.edgeDb, req.params.id),
    };
  });

  app.post<{ Params: { id: string } }>("/api/pos/tables/:id/split/roman", async (req, reply) => {
    const parsed = romanSplitSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Dati non validi", details: parsed.error.flatten() });
    }

    const ctx = resolveTableContext(req.params.id, app.edgeDb);
    if (!ctx) return reply.status(404).send({ error: "Tavolo non trovato" });

    const bill = consolidateBillForTable(app.edgeDb,req.params.id);
    if (bill.lines.length === 0) {
      return reply.status(400).send({ error: "Nessuna voce da dividere" });
    }

    // "N conti analitici + il resto alla romana": ammesso solo quando ogni conto con righe è già
    // stato incassato; le quote dividono il resto (coperti rimasti compresi).
    const analyticNow = getAnalyticSplit(req.params.id);
    const analyticBlocksRoman =
      analyticNow != null &&
      analyticNow.checks.some((c) => !c.paid && c.lineIds.length > 0);
    if (getRomanSplit(req.params.id) || analyticBlocksRoman) {
      return reply.status(409).send({
        error: analyticBlocksRoman
          ? "Incassa prima i conti analitici già composti, poi dividi il resto alla romana"
          : "Split già attivo su questo tavolo",
      });
    }
    if (bill.total <= 0) {
      return reply.status(400).send({ error: "Nessun importo da dividere" });
    }

    const split = startRomanSplit(req.params.id, parsed.data.shares, bill.total);
    broadcastTableStatus(req.params.id, "SPLIT_IN_PROGRESS");

    return {
      ok: true,
      romanSplit: {
        shares: split.shares,
        shareAmounts: split.shareAmounts,
        paidShares: split.paidShares,
        remainingShares: split.shares,
        nextShareAmount: split.shareAmounts[0],
      },
      bill: consolidateBillForTable(app.edgeDb,req.params.id),
    };
  });

  app.post<{ Params: { id: string } }>("/api/pos/tables/:id/split/analytic", async (req, reply) => {
    const parsed = analyticSplitSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Dati non validi", details: parsed.error.flatten() });
    }

    const ctx = resolveTableContext(req.params.id, app.edgeDb);
    if (!ctx) return reply.status(404).send({ error: "Tavolo non trovato" });

    const bill = consolidateBillForTable(app.edgeDb,req.params.id);
    if (bill.lines.length === 0) {
      return reply.status(400).send({ error: "Nessuna voce da dividere" });
    }

    const lineIds = new Set(bill.lines.map((l) => l.id));

    if (parsed.data.checks) {
      const seen = new Set<string>();
      const paidCheckIds = new Set(
        (getAnalyticSplit(req.params.id)?.checks ?? []).filter((c) => c.paid).map((c) => c.id),
      );
      for (const check of parsed.data.checks) {
        if (paidCheckIds.has(check.id)) continue; // conto già incassato: non si tocca
        // Id di righe intere (split avviato prima dell'espansione in unità) → loro unità.
        check.lineIds = resolveAssignedLineIds(check.lineIds, lineIds, false);
        for (const lineId of check.lineIds) {
          if (!lineIds.has(lineId)) {
            return reply.status(400).send({ error: `Riga ${lineId} non valida` });
          }
          if (seen.has(lineId)) {
            return reply.status(400).send({ error: "Riga assegnata a più conti" });
          }
          seen.add(lineId);
        }
      }

      let split = getAnalyticSplit(req.params.id);
      if (!split) {
        if (hasActiveSplit(req.params.id)) {
          return reply.status(409).send({ error: "Altro split già attivo" });
        }
        split = startAnalyticSplit(req.params.id, parsed.data.checks.length);
      }

      const result = updateAnalyticSplit(req.params.id, parsed.data.checks);
      if (!result.ok) return reply.status(400).send({ error: result.error });

      return {
        ok: true,
        bill: consolidateBillForTable(app.edgeDb,req.params.id),
      };
    }

    const checkCount = parsed.data.checkCount ?? 2;
    if (hasActiveSplit(req.params.id)) {
      return reply.status(409).send({ error: "Split già attivo su questo tavolo" });
    }

    startAnalyticSplit(req.params.id, checkCount);

    return {
      ok: true,
      bill: consolidateBillForTable(app.edgeDb,req.params.id),
    };
  });

  app.post<{ Params: { id: string } }>("/api/pos/tables/:id/split/cancel", async (req, reply) => {
    const ctx = resolveTableContext(req.params.id, app.edgeDb);
    if (!ctx) return reply.status(404).send({ error: "Tavolo non trovato" });

    const result = cancelActiveSplit(req.params.id);
    if (!result.ok) return reply.status(409).send({ error: result.error });

    broadcastTableStatus(req.params.id, "OCCUPIED");
    return {
      ok: true,
      bill: consolidateBillForTable(app.edgeDb, req.params.id),
    };
  });

  app.post<{ Params: { id: string } }>("/api/pos/tables/:id/prebill", async (req, reply) => {
    const ctx = resolveTableContext(req.params.id, app.edgeDb);
    if (!ctx) return reply.status(404).send({ error: "Tavolo non trovato" });

    const bill = consolidateBillForTable(app.edgeDb,req.params.id);
    if (bill.lines.length === 0) {
      return reply.status(400).send({ error: "Nessuna voce da stampare" });
    }

    const printer =
      app.edgeDb.select().from(printers).all().find((p) => p.enabled && p.workCenter === "BAR") ??
      app.edgeDb.select().from(printers).all().find((p) => p.enabled);

    const payload = buildPrebillTicket({
      tableLabel: ctx.label,
      lines: bill.lines.map((l) => ({
        name: l.name,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        lineTotal: l.lineTotal,
      })),
      total: bill.total,
    });

    const printResult = await printQueued(app.edgeDb, {
      kind: "PRECONTO",
      tableLabel: ctx.label,
      printerId: printer?.id ?? "cassa",
      label: `prebill-${req.params.id}`,
      payload: payload,
    });

    setBillRequested(req.params.id);
    broadcastTableStatus(req.params.id, "BILL_REQUESTED");

    const printWarnings = reportPrintFailures(app.edgeDb, "PRECONTO", ctx.label, [printResult]);
    return {
      ok: true,
      bill,
      printResult,
      printWarnings,
      status: "BILL_REQUESTED" as const,
    };
  });

  // Incassi con esito fiscale incerto (l'RT non ha risposto): vanno verificati da un responsabile.
  app.get("/api/pos/pending-receipts", async () => ({ pending: listPendingReceipts() }));

  app.post<{ Params: { id: string } }>(
    "/api/pos/tables/:id/pending-receipt/resolve",
    async (req, reply) => {
      const body = (req.body ?? {}) as {
        pin?: string;
        outcome?: "ISSUED" | "NOT_ISSUED";
        rtDocumentNumber?: string;
      };
      if (body.outcome !== "ISSUED" && body.outcome !== "NOT_ISSUED") {
        return reply.status(400).send({ error: "Esito non valido (ISSUED o NOT_ISSUED)" });
      }
      const pending = getPendingReceipt(req.params.id);
      if (!pending) return reply.status(404).send({ error: "Nessun incasso da verificare su questo tavolo" });

      const manager = await verifyManagerPin(app.edgeDb, body.pin ?? "");
      if (!manager) {
        return reply.status(403).send({ error: "PIN responsabile non valido", code: "MANAGER_PIN_REQUIRED" });
      }

      if (body.outcome === "NOT_ISSUED") {
        clearPendingReceipt(req.params.id);
      } else {
        confirmPendingReceiptIssued(req.params.id, manager.id, body.rtDocumentNumber?.trim());
      }

      writeEdgeAudit(app.edgeDb, {
        staffId: manager.id,
        operation: "RECEIPT_PENDING_RESOLVED",
        severity: "WARNING",
        nextState: {
          tableId: req.params.id,
          outcome: body.outcome,
          amount: pending.amount,
          rtRef: pending.rtRef,
          rtDocumentNumber: body.rtDocumentNumber ?? null,
        },
      });

      return { ok: true, outcome: body.outcome, pending: getPendingReceipt(req.params.id) ?? null };
    },
  );

  app.post<{ Params: { id: string } }>("/api/pos/tables/:id/pay", async (req, reply) => {
    const parsed = payTableSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Dati non validi", details: parsed.error.flatten() });
    }

    const ctx = resolveTableContext(req.params.id, app.edgeDb);
    if (!ctx) return reply.status(404).send({ error: "Tavolo non trovato" });

    const roman = getRomanSplit(req.params.id);
    const analytic = getAnalyticSplit(req.params.id);

    let splitMode: "FULL" | "ROMAN" | "ANALYTIC" = "FULL";
    if (parsed.data.splitMode === "ANALYTIC" || (analytic && parsed.data.checkId)) {
      splitMode = "ANALYTIC";
    } else if (parsed.data.splitMode === "ROMAN" || roman) {
      splitMode = "ROMAN";
    }

    if (roman && splitMode === "FULL") {
      return reply.status(400).send({
        error: "Split romano attivo — paga le quote singolarmente",
      });
    }
    if (splitMode === "ANALYTIC" && !parsed.data.checkId) {
      return reply.status(400).send({ error: "checkId obbligatorio per split analitico" });
    }

    const state = app.edgeDb.select().from(edgeState).where(sql`id = 1`).get();

    const result = await executeTablePayment({
      edgeDb: app.edgeDb,
      tableId: req.params.id,
      locationId: state?.locationId ?? "unknown",
      paymentMethod: parsed.data.paymentMethod,
      paymentSplits: parsed.data.paymentSplits,
      amountReceived: parsed.data.amountReceived,
      splitMode,
      checkId: parsed.data.checkId,
      paymentRequestId: parsed.data.paymentRequestId,
      operatorId: parsed.data.operatorId,
      operatorName: parsed.data.operatorName,
      tableLabel: ctx.label,
      isVirtual: ctx.isVirtual,
      virtualType: ctx.virtualType,
      documentType: parsed.data.documentType,
      invoiceCustomer: parsed.data.invoiceCustomer,
      fullMealReceipt: parsed.data.fullMealReceipt,
      resumePendingId: parsed.data.resumePendingId,
      guests: getTableRuntime(req.params.id).guests ?? ctx.defaultGuests ?? undefined,
    });

    if (!result.ok) {
      return reply
        .status(result.status ?? 400)
        .send({ error: result.error, ...("code" in result ? { code: result.code } : {}) });
    }

    return {
      ok: true,
      receipt: result.receipt,
      receiptPath: result.receiptPath,
      change: result.change,
      tableId: req.params.id,
      status: result.tableFreed
        ? ("FREE" as const)
        : getTableRuntime(req.params.id).status === "SPLIT_IN_PROGRESS"
          ? ("SPLIT_IN_PROGRESS" as const)
          : ("OCCUPIED" as const),
      romanSplitComplete: result.romanSplitComplete,
      analyticSplitComplete: result.analyticSplitComplete,
      paidShares: result.paidShares,
      totalShares: result.totalShares,
      paidCheckId: result.paidCheckId,
      invoice: result.invoice,
      bill: result.tableFreed ? null : consolidateBillForTable(app.edgeDb,req.params.id),
    };
  });

  app.post<{ Params: { id: string } }>("/api/pos/payment-requests/:id/reject", async (req, reply) => {
    const rejected = rejectPaymentRequest(req.params.id);
    if (!rejected) return reply.status(404).send({ error: "Richiesta non trovata" });

    broadcast({
      type: "PAYMENT_REJECTED",
      payload: { requestId: req.params.id },
      timestamp: new Date().toISOString(),
      messageId: randomUUID(),
    });

    return { ok: true };
  });

  app.post("/api/pos/counter-sale", async (req, reply) => {
    if (!isCashSessionOpen(app.edgeDb)) return reply.status(409).send(CASH_SESSION_CLOSED);
    const parsed = counterSaleSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "Dati non validi", details: parsed.error.flatten() });
    }

    const virtualTable = findVirtualTable(app.edgeDb, parsed.data.channel);
    if (!virtualTable) {
      return reply.status(404).send({ error: "Tavolo virtuale non configurato" });
    }

    const now = new Date().toISOString();
    const lines: OrderLine[] = parsed.data.lines.map((l) => ({
      id: l.id ?? randomUUID(),
      productId: l.productId,
      name: l.name,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      basePrice: l.basePrice,
      channel: parsed.data.channel,
      notes: l.notes,
      variants: l.variants,
      course: l.course,
      hold: isHeldCourse(l.course),
      dessertDefer: l.dessertDefer,
    }));

    const order: TableOrder = {
      id: randomUUID(),
      tableId: virtualTable.id,
      operatorId: parsed.data.operatorId,
      operatorName: parsed.data.operatorName,
      channel: parsed.data.channel,
      lines,
      createdAt: now,
      updatedAt: now,
      submittedAt: now,
    };

    const existingDraft = getOrderByTable(virtualTable.id);
    if (existingDraft) {
      return reply.status(409).send({ error: "Bozza aperta sul tavolo virtuale — completa o annulla prima" });
    }

    upsertOrder(order);
    markOrderSubmitted(order.id);

    const bill = consolidateBillForTable(app.edgeDb,virtualTable.id);
    return reply.status(201).send({
      ok: true,
      orderId: order.id,
      tableId: virtualTable.id,
      tableLabel: virtualTable.label,
      bill,
    });
  });
}
