/**
 * Doppio scontrino: incasso "da verificare" dopo il timeout dell'RT (nessun nuovo incasso finché un
 * responsabile non controlla), annullo con PIN + motivo + conferma RT. (Setup come fix-test-3-novembre.)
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
// RT collegato ma che non risponde mai: ogni scontrino va in timeout (esito incerto)
process.env.FISCAL_BRIDGE_MODE = "axonfpid";
process.env.AXONFPID_DIR = join(dir, "axon");
process.env.AXONFPID_TIMEOUT_MS = "300";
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


describe("incasso da verificare dopo timeout RT", () => {
  it("apre la cassa", async () => {
    await openCash();
  });

  it("timeout: incasso non registrato, tavolo bloccato, nessun secondo scontrino", async () => {
    const t = tableA;
    expect((await sendOrder(t, [line(ids.pizza, "Margherita", 8)])).status).toBe(200);
    const first = await pay(t);
    expect(first.status).toBe(409);
    expect(first.body.code).toBe("RECEIPT_PENDING_VERIFICATION");

    const list = await api<{ pending: { tableId: string; amount: number; rtRef: string }[] }>("GET", "/api/pos/pending-receipts");
    expect(list.body.pending).toHaveLength(1);
    expect(list.body.pending[0]).toMatchObject({ tableId: t, amount: 8 });
    expect(list.body.pending[0]!.rtRef).toMatch(/^RT-/);

    // riprovare NON deve inviare un altro scontrino all'RT
    const again = await pay(t);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("RECEIPT_PENDING_VERIFICATION");
  });

  it("la risoluzione richiede il PIN di un responsabile", async () => {
    const noPin = await api("POST", `/api/pos/tables/${tableA}/pending-receipt/resolve`, { outcome: "NOT_ISSUED" });
    expect(noPin.status).toBe(403);
    const waiter = await api("POST", `/api/pos/tables/${tableA}/pending-receipt/resolve`, { pin: "1234", outcome: "NOT_ISSUED" });
    expect(waiter.status).toBe(403);
  });

  it("non completa un incasso senza conferma dello scontrino emesso", async () => {
    const res = await pay(tableA, { resumePendingId: randomUUID() });
    expect(res.status).toBe(409);
  });

  it("scontrino emesso: l'incasso si completa senza riemetterlo", async () => {
    const pendingId = (await api<{ pending: { id: string }[] }>("GET", "/api/pos/pending-receipts")).body.pending[0]!.id;
    const resolved = await api("POST", `/api/pos/tables/${tableA}/pending-receipt/resolve`, {
      pin: CASHIER_PIN,
      outcome: "ISSUED",
      rtDocumentNumber: "0042",
    });
    expect(resolved.status).toBe(200);
    const done = await pay(tableA, { resumePendingId: pendingId });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.receipt.id).toMatch(/^RT-/);
    const list = await api<{ pending: unknown[] }>("GET", "/api/pos/pending-receipts");
    expect(list.body.pending).toHaveLength(0);
  });

  it("scontrino NON emesso: si sblocca e si può riprovare", async () => {
    const t = tableB;
    expect((await sendOrder(t, [line(ids.pizza, "Margherita", 8)])).status).toBe(200);
    expect((await pay(t)).status).toBe(409);
    const resolved = await api("POST", `/api/pos/tables/${t}/pending-receipt/resolve`, { pin: CASHIER_PIN, outcome: "NOT_ISSUED" });
    expect(resolved.status).toBe(200);
    // sbloccato: il nuovo tentativo parte (e va di nuovo in timeout, quindi di nuovo da verificare)
    const retry = await pay(t);
    expect(retry.body.code).toBe("RECEIPT_PENDING_VERIFICATION");
  });
});

describe("annullo documento rafforzato", () => {
  async function firstDoc() {
    const docs = await api<{ documents: { id: string; status: string }[] }>("GET", "/api/fiscal-documents?limit=20");
    return docs.body.documents.find((d) => d.status === "ISSUED")!;
  }

  it("senza PIN responsabile o senza motivo viene rifiutato", async () => {
    const doc = await firstDoc();
    expect((await api("POST", `/api/fiscal-documents/${doc.id}/void`, { reason: "doppio scontrino" })).status).toBe(403);
    expect((await api("POST", `/api/fiscal-documents/${doc.id}/void`, { managerPin: "1234", reason: "doppio scontrino" })).status).toBe(403);
    expect((await api("POST", `/api/fiscal-documents/${doc.id}/void`, { managerPin: CASHIER_PIN })).status).toBe(400);
  });

  it("documento RT: serve il numero dell'annullo fatto sull'RT", async () => {
    const doc = await firstDoc();
    const noNumber = await api<{ code?: string }>("POST", `/api/fiscal-documents/${doc.id}/void`, {
      managerPin: CASHIER_PIN,
      reason: "doppio scontrino",
    });
    expect(noNumber.status).toBe(409);
    expect(noNumber.body.code).toBe("RT_VOID_NUMBER_REQUIRED");

    const ok = await api<{ document: { status: string; voidReason: string } }>("POST", `/api/fiscal-documents/${doc.id}/void`, {
      managerPin: CASHIER_PIN,
      reason: "doppio scontrino",
      rtVoidNumber: "0043",
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.document.status).toBe("VOIDED");
    expect(ok.body.document.voidReason).toContain("0043");
  });
});
