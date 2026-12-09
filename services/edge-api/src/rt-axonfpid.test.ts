/**
 * Stampante fiscale reale (Hydra II RT via axonFPiD) con l'Edge completo: un RT finto legge i
 * documenti dalla cartella come axonFPiD e risponde OK. Verifica che gli incassi con sconto in
 * euro e con arrotondamento ai 5 centesimi arrivino all'RT con righe e pagamenti che quadrano
 * (prima l'RT li rifiutava) e che la chiusura giornaliera si completi registrando il numero della
 * Z eseguita dal pannello dell'RT.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "pg-rt-"));
process.env.HARDWARE_BRIDGE_MODE = "network";
// RT collegato tramite la cartella di axonFPiD, con un RT finto che risponde OK
process.env.FISCAL_BRIDGE_MODE = "axonfpid";
process.env.AXONFPID_DIR = join(dir, "axon");
process.env.AXONFPID_TIMEOUT_MS = "3000";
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

let rt: { stop(): void; documents: string[] };

beforeAll(async () => {
  await printer.start();
  mkdirSync(join(dir, "axon"), { recursive: true });
  const { startFakeRt } = await import("@pizzaguys/hardware-bridge");
  rt = startFakeRt({ dir: join(dir, "axon"), pollMs: 20 });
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
  rt?.stop();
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



/** Righe vendita e pagamenti dell'ultimo documento ricevuto dall'RT finto. */
function lastRtDocument() {
  const doc = rt.documents.at(-1) ?? "";
  const lines = doc.split(/\r?\n/).filter(Boolean);
  const sale = lines.filter((l) => l.startsWith("3/"));
  const pay = lines.filter((l) => l.startsWith("5/"));
  const cents = (s: string) => Math.round(Number(s) * 100);
  const saleCents = sale.reduce((s, l) => {
    const f = l.split("/");
    return s + Math.round(Number(f[4]) * cents(f[5]!));
  }, 0);
  const payCents = pay.reduce((s, l) => s + cents(l.split("/")[2]!), 0);
  return { doc, sale, pay, saleCents, payCents };
}

describe("RT reale: incassi e chiusura", () => {
  let sessionId = "";

  it("apre la cassa", async () => {
    const res = await api<{ id: string; session?: { id: string } }>("POST", "/api/cash-sessions/open", {
      pin: CASHIER_PIN,
      service: "DINNER",
      openingFund: 100,
    });
    expect(res.status).toBe(201);
    sessionId = res.body.session?.id ?? res.body.id;
    expect(sessionId).toBeTruthy();
  });

  it("incasso con sconto in euro: scontrino emesso, nessuna riga negativa, il totale quadra", async () => {
    expect((await sendOrder(tableA, [line(ids.pizza, "Margherita", 8, 2), line(ids.drink, "Coca Cola", 3)])).status).toBe(200);
    const disc = await api("POST", `/api/pos/tables/${tableA}/discount-amount`, { amount: 2.5, managerPin: CASHIER_PIN });
    expect(disc.status, JSON.stringify(disc.body)).toBe(200);
    const paid = await pay(tableA, { paymentMethod: "CASH", amountReceived: 50 });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.receipt.id).toMatch(/^RT-HUBBI_/);

    const rtDoc = lastRtDocument();
    expect(rtDoc.sale.some((l) => l.includes("/-"))).toBe(false);
    expect(rtDoc.payCents).toBe(rtDoc.saleCents);
    expect(rtDoc.payCents).toBe(1650); // 2 × 8,00 + 3,00 - 2,50
  });

  it("prezzi che non arrivano ai 5 centesimi: la cassa arrotonda e l'RT riceve righe che quadrano", async () => {
    expect((await sendOrder(tableB, [line(ids.drink, "Coca Cola", 3.33, 3)])).status).toBe(200);
    const paid = await pay(tableB);
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    const rtDoc = lastRtDocument();
    expect(rtDoc.payCents).toBe(1000); // 9,99 arrotondato a 10,00
    expect(rtDoc.saleCents).toBe(1000);
  });

  it("chiusura giornaliera: la Z si registra col numero letto sull'RT", async () => {
    const summary = await api<{ theoretical: { expectedCash: number; posSales: number } }>(
      "GET",
      `/api/cash-sessions/${sessionId}/summary`,
    );
    const closed = await api("POST", `/api/cash-sessions/${sessionId}/close`, {
      pin: CASHIER_PIN,
      countedCash: summary.body.theoretical.expectedCash,
      posDeclared: summary.body.theoretical.posSales,
      closingFundLeft: 100,
    });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);

    const pre = await api<{ canClose: boolean; blockers: string[]; zManual: boolean }>("GET", "/api/closure/pre-check");
    expect(pre.body.canClose, JSON.stringify(pre.body.blockers)).toBe(true);
    expect(pre.body.zManual).toBe(true);

    const docsBefore = rt.documents.length;
    const noNumber = await api<{ code?: string }>("POST", "/api/closure/z-report", {});
    expect(noNumber.status).toBe(409);
    expect(noNumber.body.code).toBe("Z_MANUAL_REQUIRED");
    expect((await api("POST", "/api/closure/z-report", { manualZNumber: "abc" })).status).toBe(400);

    const z = await api<{ zNumber: number; manual: boolean }>("POST", "/api/closure/z-report", { manualZNumber: "123" });
    expect(z.status, JSON.stringify(z.body)).toBe(200);
    expect(z.body).toMatchObject({ zNumber: 123, manual: true });
    // Nessun comando inviato all'RT per la Z
    expect(rt.documents.length).toBe(docsBefore);

    const done = await api<{ closure: { zNumber: number } }>("POST", "/api/closure/complete", {
      operatorId: ids.cashier,
      operatorName: "Carla Test",
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.closure.zNumber).toBe(123);
  });
});
