import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FiscalOrderInput } from "../types.js";
import { AxonFpidFiscal } from "./fiscal.js";
import { startFakeRt } from "./fake-rt.js";
import { describeFailure, isCompleteResponse, parseResponseXml } from "./response.js";
import { buildReceiptLines, fitLinesToTotal, sanitizeDescription, Sf20BuildError } from "./sf20.js";

const order = (over: Partial<FiscalOrderInput> = {}): FiscalOrderInput => ({
  locationId: "loc1",
  paymentMethod: "CASH",
  lines: [
    { name: "Margherita", quantity: 2, unitPrice: 6.5, vatRate: 10 },
    { name: "Coca Cola 33cl", quantity: 1, unitPrice: 3, vatRate: 22 },
  ],
  ...over,
});

describe("sf20", () => {
  it("costruisce righe, sottototale e pagamento contanti", () => {
    expect(buildReceiptLines(order())).toEqual([
      "3/S/Margherita//2/6.50/1/10///0/",
      "3/S/Coca Cola 33cl//1/3.00/2/22///0/",
      "U/",
      "5/1/16.00////PC//",
    ]);
  });

  it("mappa POS, ticket e pagamenti misti", () => {
    const lines = buildReceiptLines(
      order({
        paymentSplits: [
          { paymentMethod: "MEAL_VOUCHER", amount: 6 },
          { paymentMethod: "POS", amount: 10 },
        ],
      }),
    );
    expect(lines.slice(-2)).toEqual(["5/3/6.00////NR/TKT/", "5/4/10.00////PE//"]);
  });

  it("aggiunge la riga di identificazione solo se configurata", () => {
    const lines = buildReceiptLines(order(), {
      repartoByVat: { 10: 1, 22: 2, 4: 3 },
      identLine: "I/1/0/",
      maxDescriptionLength: 32,
      serviceFlag: 0,
      cashSendsReceived: false,
    });
    expect(lines[0]).toBe("I/1/0/");
  });

  it("rifiuta fattura, prova, aliquota sconosciuta e pagamenti che non quadrano", () => {
    expect(() => buildReceiptLines(order({ documentType: "INVOICE" }))).toThrow(Sf20BuildError);
    expect(() => buildReceiptLines(order({ documentType: "TRAINING" }))).toThrow(Sf20BuildError);
    expect(() =>
      buildReceiptLines(order({ lines: [{ name: "X", quantity: 1, unitPrice: 1, vatRate: 5 }] })),
    ).toThrow(/aliquota/);
    expect(() =>
      buildReceiptLines(order({ paymentSplits: [{ paymentMethod: "CASH", amount: 15 }] })),
    ).toThrow(/diversi dal totale/);
    expect(() => buildReceiptLines(order({ paymentMethod: "OTHER" }))).toThrow(/non supportato/);
  });

  it("sconto in euro: niente riga negativa, lo sconto va sui prezzi e il totale quadra", () => {
    // Come lo manda la cassa: righe + riga "Sconto" negativa, pagamento del netto.
    const lines = buildReceiptLines(
      order({
        lines: [
          { name: "Margherita", quantity: 2, unitPrice: 6.5, vatRate: 10 },
          { name: "Coca Cola 33cl", quantity: 1, unitPrice: 3, vatRate: 10 },
          { name: "Sconto", quantity: 1, unitPrice: -2, vatRate: 10 },
        ],
        paymentSplits: [{ paymentMethod: "CASH", amount: 14 }],
      }),
    );
    expect(lines.some((l) => l.includes("/-"))).toBe(false);
    // 16,00 - 2,00 di sconto: 13,00 → 11,38 e 3,00 → 2,62 (in proporzione), totale 14,00
    expect(lines).toEqual([
      "3/S/Margherita//2/5.69/1/10///0/",
      "3/S/Coca Cola 33cl//1/2.62/1/10///0/",
      "U/",
      "5/1/14.00////PC//",
    ]);
  });

  it("arrotondamento ai 5 centesimi e prezzi riscalati: righe divise per quadrare al centesimo", () => {
    // 3 × 4,33 = 12,99 incassati 13,00 (arrotondamento della cassa)
    const lines = buildReceiptLines(
      order({
        lines: [{ name: "Birra", quantity: 3, unitPrice: 4.33, vatRate: 10 }],
        paymentSplits: [{ paymentMethod: "POS", amount: 13 }],
      }),
    );
    expect(lines).toEqual(["3/S/Birra//2/4.33/1/10///0/", "3/S/Birra//1/4.34/1/10///0/", "U/", "5/4/13.00////PE//"]);
  });

  it("le righe a 0 € (omaggio) non vanno sull'RT", () => {
    const items = fitLinesToTotal([
      { name: "Pizza", quantity: 1, unitPrice: 8, vatRate: 10 },
      { name: "Caffe omaggio", quantity: 1, unitPrice: 0, vatRate: 10 },
    ]);
    expect(items).toEqual([{ name: "Pizza", quantity: 1, unitCents: 800, vatRate: 10 }]);
  });

  it("la somma delle righe è sempre uguale all'incassato", () => {
    for (let n = 0; n < 200; n++) {
      const src = Array.from({ length: 1 + (n % 6) }, (_, i) => ({
        name: `P${i}`,
        quantity: 1 + ((n + i) % 5),
        unitPrice: Math.round((3 + ((n * 7 + i * 13) % 900) / 100) * 100) / 100,
        vatRate: 10,
      }));
      const gross = src.reduce((s, l) => s + Math.round(l.quantity * l.unitPrice * 100), 0);
      const discount = n % 3 === 0 ? Math.min(500, gross - 100) : 0;
      const withDiscount = discount
        ? [...src, { name: "Sconto", quantity: 1, unitPrice: -discount / 100, vatRate: 10 }]
        : src;
      const target = Math.ceil((gross - discount) / 5) * 5;
      const items = fitLinesToTotal(withDiscount, target);
      expect(items.reduce((s, it) => s + it.quantity * it.unitCents, 0)).toBe(target);
      expect(items.every((it) => it.unitCents > 0 && Number.isInteger(it.quantity))).toBe(true);
    }
  });

  it("ripulisce le descrizioni", () => {
    expect(sanitizeDescription("Caffè/Èspresso; DOPPIO", 32)).toBe("Caffe Espresso DOPPIO");
    expect(sanitizeDescription("   ", 32)).toBe("ARTICOLO");
    expect(sanitizeDescription("A".repeat(50), 10)).toHaveLength(10);
  });
});

describe("response", () => {
  it("legge esito OK e KO", () => {
    const ok = parseResponseXml("<R><ESITO>OK</ESITO><REPLY>00</REPLY></R>");
    expect(ok.ok).toBe(true);
    const ko = parseResponseXml(
      "<R><ESITO>NON OK</ESITO><REPLY>44</REPLY><ECCEZIONE><RIGA>2</RIGA><CODICE>44</CODICE></ECCEZIONE></R>",
    );
    expect(ko.ok).toBe(false);
    expect(describeFailure(ko)).toContain("Carta finita");
    expect(isCompleteResponse("<R><ESITO>OK")).toBe(false);
  });
});

describe("AxonFpidFiscal con RT finto", () => {
  let dir = "";
  let rt: ReturnType<typeof startFakeRt> | undefined;
  afterEach(() => rt?.stop());

  it("emette lo scontrino e lascia il documento nella cartella", async () => {
    dir = await mkdtemp(join(tmpdir(), "pg-axon-"));
    rt = startFakeRt({ dir });
    const fiscal = new AxonFpidFiscal({ dir, timeoutMs: 3000, pollMs: 20 });
    const res = await fiscal.emitReceipt(order());
    expect(res.success).toBe(true);
    expect(res.receipt?.id).toMatch(/^RT-HUBBI_/);
    expect(rt.documents).toHaveLength(1);
    expect(rt.documents[0]).toContain("3/S/Margherita//2/6.50/1/10///0/");
  });

  it("segnala l'errore dell'RT (carta finita) senza dare lo scontrino per emesso", async () => {
    dir = await mkdtemp(join(tmpdir(), "pg-axon-"));
    rt = startFakeRt({ dir, failWithReply: "44" });
    const res = await new AxonFpidFiscal({ dir, timeoutMs: 3000, pollMs: 20 }).emitReceipt(order());
    expect(res.success).toBe(false);
    expect(res.error).toContain("Carta finita");
  });

  it("al timeout non ripete e avvisa di controllare l'RT", async () => {
    dir = await mkdtemp(join(tmpdir(), "pg-axon-"));
    rt = startFakeRt({ dir, silent: true });
    const res = await new AxonFpidFiscal({ dir, timeoutMs: 300, pollMs: 20 }).emitReceipt(order());
    expect(res.success).toBe(false);
    expect(res.error).toContain("NON ripetere");
    expect(rt.documents).toHaveLength(0);
    // Esito incerto: lo scontrino potrebbe essere uscito, con il riferimento per controllarlo.
    expect(res.uncertain).toBe(true);
    expect(res.pendingRef).toMatch(/^RT-/);
  });

  it("un errore dell'RT non è un esito incerto", async () => {
    dir = await mkdtemp(join(tmpdir(), "pg-axon-"));
    rt = startFakeRt({ dir });
    const res = await new AxonFpidFiscal({ dir, timeoutMs: 300, pollMs: 20 }).emitReceipt(
      order({ documentType: "INVOICE" }),
    );
    expect(res.success).toBe(false);
    expect(res.uncertain).toBeUndefined();
  });

  it("l'annullo sull'RT non è abilitato e non scrive nulla", async () => {
    dir = await mkdtemp(join(tmpdir(), "pg-axon-"));
    rt = startFakeRt({ dir });
    const res = await new AxonFpidFiscal({ dir, timeoutMs: 300, pollMs: 20 }).voidReceipt();
    expect(res.success).toBe(false);
    expect(res.unsupported).toBe(true);
    expect(rt.documents).toHaveLength(0);
  });

  it("non scrive nulla nella cartella per documenti non supportati", async () => {
    dir = await mkdtemp(join(tmpdir(), "pg-axon-"));
    rt = startFakeRt({ dir });
    const res = await new AxonFpidFiscal({ dir, timeoutMs: 300, pollMs: 20 }).emitReceipt(
      order({ documentType: "INVOICE" }),
    );
    expect(res.success).toBe(false);
    expect(rt.documents).toHaveLength(0);
  });

  it("la chiusura Z resta bloccata", async () => {
    dir = await mkdtemp(join(tmpdir(), "pg-axon-"));
    const z = await new AxonFpidFiscal({ dir }).emitZReport();
    expect(z.success).toBe(false);
    expect(z.error).toContain("non ancora abilitata");
    expect(z.unsupported).toBe(true);
  });
});

describe("Response reale dell'RT di Caserta (prova del 15/12/2026)", () => {
  it("riconosce ESITO OK nel formato scritto da axonFPiD 6.1.2", () => {
    const xml =
      '<?xml version="1.0" encoding="UTF-8" standalone="true"?>\r\n<RESPONSE>\r\n  <ESITO>OK</ESITO>\r\n  <REPLY>00</REPLY>\r\n  <DEVICE_STATUS>00</DEVICE_STATUS>\r\n  <FISCAL_STATUS>02</FISCAL_STATUS>\r\n</RESPONSE>\r\n';
    expect(isCompleteResponse(xml)).toBe(true);
    const r = parseResponseXml(xml);
    expect(r.ok).toBe(true);
    expect(r.reply).toBe("00");
    expect(r.fiscalStatus).toBe("02");
  });
});
