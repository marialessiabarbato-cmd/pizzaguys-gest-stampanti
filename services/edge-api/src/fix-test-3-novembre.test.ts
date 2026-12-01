/**
 * Test in loco del 3/11: split analitico che non blocca il tavolo, "resto alla romana",
 * doppio incasso, sconto 100% (scontrino a zero), dolce spedito che arriva in cucina,
 * storno di un dolce mai inviato e storno multiplo. Stesso Edge completo e stampante simulata
 * dei flussi critici (flows.test.ts).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "pg-fix3nov-"));
process.env.HARDWARE_BRIDGE_MODE = "network";
// La finta stampante non risponde ai comandi di stato: si evita l'attesa per ogni ticket
process.env.PRINTER_STATUS_CHECK = "off";
process.env.MOCK_PRINT_DIR = join(dir, "prints");
process.env.CLOUD_API_URL = "http://127.0.0.1:9"; // nessun Cloud: gli invii restano in coda

/** Stampante di rete simulata: raccoglie quello che riceve, si può spegnere e riaccendere. */
class FakePrinter {
  received: Buffer[] = [];
  private server: Server | null = null;
  private sockets = new Set<Socket>();
  port = 0;

  async start(port = 0) {
    this.server = createServer((s) => {
      this.sockets.add(s);
      s.on("data", (d) => this.received.push(d));
      s.on("close", () => this.sockets.delete(s));
      s.on("error", () => {});
    });
    await new Promise<void>((resolve) => this.server!.listen(port, "127.0.0.1", resolve));
    this.port = (this.server!.address() as { port: number }).port;
  }

  async stop() {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = null;
  }

  text() {
    return Buffer.concat(this.received).toString("latin1");
  }
}

const printer = new FakePrinter();
let app: FastifyInstance;
let tableA = "";
let tableB = "";
const CASHIER_PIN = "5678";
const ids = {
  cashier: randomUUID(),
  waiter: randomUUID(),
  pizza: randomUUID(),
  drink: randomUUID(),
  catPizza: randomUUID(),
  catBar: randomUUID(),
};

async function api<T = Record<string, unknown>>(method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) {
  const res = await app.inject({ method, url, payload: payload as object, remoteAddress: "127.0.0.1" });
  return { status: res.statusCode, body: (res.body ? res.json() : {}) as T };
}

beforeAll(async () => {
  await printer.start();
  const { createEdgeDb, edgeState, menuCache, printers, rooms, tables, staff, categoryRouting } = await import("@pizzaguys/edge-db");
  const { eq } = await import("drizzle-orm");
  const db = createEdgeDb(join(dir, "edge.sqlite"));
  const now = new Date().toISOString();

  // Edge già collegata a una sede, con un menu minimo (come dopo il provisioning)
  db.update(edgeState)
    .set({ status: "ACTIVE", locationId: "sede-test", locationName: "Sede di prova", apiToken: "t", schemaVersion: 1, updatedAt: now })
    .where(eq(edgeState.id, 1))
    .run();
  const snapshot = {
    categories: [
      { id: ids.catPizza, name: { it: "Pizze" }, colorHex: "#c2410c", sortOrder: 0 },
      { id: ids.catBar, name: { it: "Bibite" }, colorHex: "#0369a1", sortOrder: 1 },
    ],
    products: [
      { id: ids.pizza, categoryId: ids.catPizza, name: { it: "Margherita" }, basePrice: 8, allergenIds: [] },
      { id: ids.drink, categoryId: ids.catBar, name: { it: "Coca Cola" }, basePrice: 3, allergenIds: [] },
    ],
    variantGroups: [],
    prices: [],
    settings: { maxDiscountPercent: 20 },
  };
  db.insert(menuCache).values({ id: 1, schemaVersion: 1, payload: JSON.stringify(snapshot), updatedAt: now }).run();
  db.insert(categoryRouting).values({ categoryId: ids.catPizza, workCenter: "PIZZERIA" }).run();
  db.insert(categoryRouting).values({ categoryId: ids.catBar, workCenter: "BAR" }).run();

  // Una sola stampante fisica per tutti i reparti, come a Caserta
  for (const [id, name, wc] of [["pr-pizzeria", "Pizzeria", "PIZZERIA"], ["pr-bar", "Bar", "BAR"], ["pr-cucina", "Cucina", "CUCINA"]] as const) {
    db.insert(printers).values({ id, name, workCenter: wc, host: "127.0.0.1", port: printer.port, enabled: true, createdAt: now }).run();
  }

  const roomId = randomUUID();
  db.insert(rooms).values({ id: roomId, name: "Interna", createdAt: now }).run();
  tableA = randomUUID();
  tableB = randomUUID();
  db.insert(tables).values({ id: tableA, roomId, label: "T1", defaultGuests: 2, createdAt: now }).run();
  db.insert(tables).values({ id: tableB, roomId, label: "T2", defaultGuests: 2, createdAt: now }).run();

  for (const [id, first, role, pin] of [[ids.cashier, "Carla", "CASHIER", CASHIER_PIN], [ids.waiter, "Marco", "WAITER", "1234"]] as const) {
    db.insert(staff).values({ id, firstName: first, lastName: "Test", role, pinHash: bcrypt.hashSync(pin, 4), createdAt: now, updatedAt: now }).run();
  }

  const { buildEdgeApp } = await import("./app.js");
  const { startPrintQueue } = await import("./lib/print-queue.js");
  app = await buildEdgeApp({ logger: false, db });
  startPrintQueue(db);
  await app.ready();
});

afterAll(async () => {
  const { stopPrintQueue } = await import("./lib/print-queue.js");
  stopPrintQueue();
  await app?.close();
  await printer.stop();
  rmSync(dir, { recursive: true, force: true });
});

function line(productId: string, name: string, price: number, quantity = 1) {
  return { id: randomUUID(), productId, name, quantity, unitPrice: price, basePrice: price, channel: "TABLE", variants: [], course: 1 };
}

async function sendOrder(tableId: string, lines: ReturnType<typeof line>[]) {
  const created = await api<{ id: string }>("POST", "/api/orders", {
    tableId,
    operatorId: ids.waiter,
    operatorName: "Marco Test",
    channel: "TABLE",
    lines,
  });
  expect([200, 201], JSON.stringify(created.body)).toContain(created.status);
  const started = Date.now();
  const submitted = await api<{ ok?: boolean; printWarnings?: string[] }>("POST", `/api/orders/${created.body.id}/submit`);
  return { ...submitted, ms: Date.now() - started };
}


function dessertLine(price = 6) {
  return { ...line(ids.pizza, "Tiramisu", price), course: 4, dessertDefer: true };
}

async function openCash() {
  const res = await api<{ id: string }>("POST", "/api/cash-sessions/open", { pin: CASHIER_PIN, service: "DINNER", openingFund: 100 });
  expect(res.status).toBe(201);
}

async function pay(tableId: string, extra: Record<string, unknown> = {}) {
  return api<Record<string, any>>("POST", `/api/pos/tables/${tableId}/pay`, {
    operatorId: ids.cashier,
    operatorName: "Carla Test",
    splitMode: "FULL",
    paymentMethod: "POS",
    ...extra,
  });
}

const settle = () => new Promise((r) => setTimeout(r, 60));

describe("test in loco 3/11", () => {
  it("apre la cassa", async () => {
    await openCash();
  });

  it("doppio incasso sullo stesso tavolo: un solo scontrino", async () => {
    const t = tableA;
    expect((await sendOrder(t, [line(ids.pizza, "Margherita", 8)])).status).toBe(200);
    const [a, b] = await Promise.all([pay(t), pay(t)]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    // anche un terzo colpo a incasso già concluso viene fermato
    const c = await pay(t);
    expect(c.status).toBe(409);
    const docs = await api<{ documents?: { receiptId: string }[] }>("GET", "/api/fiscal-documents?limit=20");
    if (docs.status === 200 && docs.body.documents) {
      const ids = new Set(docs.body.documents.map((d) => d.receiptId));
      expect(ids.size).toBe(docs.body.documents.length);
    }
  });

  it("split analitico: chi paga il suo se ne va, il tavolo resta operativo", async () => {
    const t = tableB;
    const l1 = line(ids.pizza, "Margherita", 8);
    const l2 = line(ids.pizza, "Margherita", 8);
    const l3 = line(ids.pizza, "Margherita", 8);
    expect((await sendOrder(t, [l1, l2, l3])).status).toBe(200);

    const started = await api<{ bill: any }>("POST", `/api/pos/tables/${t}/split/analytic`, { checkCount: 2 });
    expect(started.status).toBe(200);
    // lo split analitico non blocca il tavolo
    const live = await api<{ id: string; status: string }[]>("GET", "/api/tables/live");
    expect(live.body.find((x) => x.id === t)?.status).not.toBe("SPLIT_IN_PROGRESS");

    const checks = started.body.bill.analyticSplit.checks as { id: string }[];
    await api("POST", `/api/pos/tables/${t}/split/analytic`, {
      checks: [
        { id: checks[0]!.id, label: "Conto 1", lineIds: [l1.id] },
        { id: checks[1]!.id, label: "Conto 2", lineIds: [] },
      ],
    });

    // il primo paga il suo
    const paid = await pay(t, { splitMode: "ANALYTIC", checkId: checks[0]!.id });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.status).toBe("OCCUPIED");
    expect(paid.body.bill.total).toBeCloseTo(16, 2);
    expect(paid.body.bill.paidLines).toHaveLength(1);
    expect(paid.body.bill.lines).toHaveLength(2);

    // una riga già pagata non si storna
    const order = (await api<{ submitted: { id: string }[] }>("GET", `/api/orders?tableId=${t}`)).body.submitted[0]!;
    const storno = await api("POST", `/api/orders/${order.id}/storno`, { lineId: l1.id, operatorId: ids.waiter, operatorName: "Marco Test" });
    expect(storno.status).toBe(400);

    // chi è rimasto può ordinare ancora: la riga nuova finisce tra le non assegnate
    const extra = line(ids.drink, "Coca Cola", 3);
    expect((await sendOrder(t, [extra])).status).toBe(200);
    const bill = await api<{ total: number; analyticSplit: { unassignedLineIds: string[] } }>("GET", `/api/pos/tables/${t}/bill`);
    expect(bill.body.total).toBeCloseTo(19, 2);
    expect(bill.body.analyticSplit.unassignedLineIds).toContain(extra.id);
  });

  it("il resto si divide alla romana tra chi è rimasto", async () => {
    const t = tableB;
    // 16 + 3 = 19 → arrotondato a 19: 2 quote, l'ultima assorbe il residuo
    const roman = await api<{ bill: any }>("POST", `/api/pos/tables/${t}/split/roman`, { shares: 2 });
    expect(roman.status, JSON.stringify(roman.body)).toBe(200);
    const amounts = roman.body.bill.romanSplit.shareAmounts as number[];
    expect(amounts).toHaveLength(2);
    expect(amounts[0]! + amounts[1]!).toBeCloseTo(19, 2);

    const q1 = await pay(t, { splitMode: "ROMAN", paymentMethod: "CASH", amountReceived: 20 });
    expect(q1.status, JSON.stringify(q1.body)).toBe(200);
    expect(q1.body.status).not.toBe("FREE");
    // Scontrino della quota: una sola riga con l'importo esatto, non tutto il tavolo riscalato.
    expect(q1.body.receipt.lines).toEqual([
      expect.objectContaining({ name: "Quota conto alla romana 1/2", quantity: 1, unitPrice: amounts[0] }),
    ]);
    await new Promise((r) => setTimeout(r, 8_200)); // oltre la finestra anti-doppio-colpo
    const q2 = await pay(t, { splitMode: "ROMAN", paymentMethod: "CASH", amountReceived: 20 });
    expect(q2.status, JSON.stringify(q2.body)).toBe(200);
    expect(q2.body.status).toBe("FREE");
  }, 20_000);

  it("sconto 100%: scontrino a zero (omaggio) senza passare dall'RT", async () => {
    const t = tableA;
    expect((await sendOrder(t, [line(ids.pizza, "Margherita", 8), line(ids.drink, "Coca Cola", 3)])).status).toBe(200);
    // oltre il massimo della sede (20%) ma 100% è ammesso con PIN
    const tooMuch = await api("POST", `/api/pos/tables/${t}/discount-preset`, { percent: 50, managerPin: CASHIER_PIN });
    expect(tooMuch.status).toBe(400);
    const noPin = await api("POST", `/api/pos/tables/${t}/discount-preset`, { percent: 100 });
    expect(noPin.status).toBe(401);
    const full = await api<{ bill: { total: number } }>("POST", `/api/pos/tables/${t}/discount-preset`, { percent: 100, managerPin: CASHIER_PIN });
    expect(full.status, JSON.stringify(full.body)).toBe(200);
    expect(full.body.bill.total).toBe(0);

    await new Promise((r) => setTimeout(r, 8_200));
    const res = await pay(t, { paymentMethod: "OTHER" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.receipt.id).toMatch(/^OMAGGIO-/);
    expect(res.body.receipt.total).toBe(0);
    expect(res.body.status).toBe("FREE");
  }, 20_000);

  it("dolce ordinato da solo: con Spedisci arriva in cucina", async () => {
    const t = tableA;
    printer.received = [];
    expect((await sendOrder(t, [dessertLine()])).status).toBe(200);
    await settle();
    expect(printer.text().toUpperCase()).toContain("TIRAMISU");
  });

  it("dolce ordinato insieme al pasto: resta in coda finché non si preme X DOLCE; lo storno non stampa annullo", async () => {
    const t = tableB;
    printer.received = [];
    const dessert = dessertLine();
    expect((await sendOrder(t, [line(ids.pizza, "Margherita", 8), dessert])).status).toBe(200);
    await settle();
    expect(printer.text().toUpperCase()).toContain("MARGHERITA");
    expect(printer.text().toUpperCase()).not.toContain("TIRAMISU");

    const order = (await api<{ submitted: { id: string }[] }>("GET", `/api/orders?tableId=${t}`)).body.submitted[0]!;
    printer.received = [];
    const storno = await api("POST", `/api/orders/${order.id}/storno`, { lineId: dessert.id, operatorId: ids.waiter, operatorName: "Marco Test" });
    expect(storno.status).toBe(200);
    await settle();
    expect(printer.text().toUpperCase()).not.toContain("ANNULLO");
  });

  it("dopo X DOLCE i dolci aggiunti partono subito e lo storno stampa l'annullo", async () => {
    const t = tableB;
    expect((await api("POST", "/api/orders/release-dessert", { tableId: t })).status).toBe(200);
    printer.received = [];
    const late = dessertLine(5);
    expect((await sendOrder(t, [line(ids.drink, "Coca Cola", 3), late])).status).toBe(200);
    await settle();
    expect(printer.text().toUpperCase()).toContain("TIRAMISU");

    const orders = (await api<{ submitted: { id: string; lines: { id: string }[] }[] }>("GET", `/api/orders?tableId=${t}`)).body.submitted;
    const order = orders.find((o) => o.lines.some((l) => l.id === late.id))!;
    printer.received = [];
    const storno = await api("POST", `/api/orders/${order.id}/storno`, { lineId: late.id, operatorId: ids.waiter, operatorName: "Marco Test" });
    expect(storno.status).toBe(200);
    await settle();
    expect(printer.text().toUpperCase()).toContain("ANNULLO");
  });

  it("storno multiplo: un solo ticket con tutti i piatti", async () => {
    const t = tableA;
    const a = line(ids.pizza, "Pizza Uno", 8);
    const b = line(ids.pizza, "Pizza Due", 8);
    const c = line(ids.pizza, "Pizza Tre", 8);
    expect((await sendOrder(t, [a, b, c])).status).toBe(200);
    const order = (await api<{ submitted: { id: string; lines: { id: string }[] }[] }>("GET", `/api/orders?tableId=${t}`)).body.submitted.find((o) =>
      o.lines.some((l) => l.id === a.id),
    )!;
    await settle(); // la comanda originale esce in coda: la si lascia finire prima di contare
    printer.received = [];
    const res = await api<{ voided: unknown[]; skipped: unknown[] }>("POST", "/api/orders/storno-batch", {
      lines: [
        { orderId: order.id, lineId: a.id },
        { orderId: order.id, lineId: b.id },
      ],
      operatorId: ids.waiter,
      operatorName: "Marco Test",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.voided).toHaveLength(2);
    await settle();
    const out = printer.text().toUpperCase();
    expect(out).toContain("PIZZA UNO");
    expect(out).toContain("PIZZA DUE");
    expect(out).not.toContain("PIZZA TRE");
    expect(out.split("ANNULLO PIATTO").length - 1).toBe(1);
    const bill = await api<{ total: number }>("GET", `/api/pos/tables/${t}/bill`);
    // restano "Pizza Tre" (8) e il dolce ordinato da solo nel test precedente (6)
    expect(bill.body.total).toBeCloseTo(14, 2);
  });
});
