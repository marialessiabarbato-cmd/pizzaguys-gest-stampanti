import { describe, expect, it } from "vitest";
import { analyticSplitSchema, printerHostSchema, updatePrinterSchema } from "./edge.js";

describe("printerHostSchema", () => {
  it.each(["192.168.123.100", "10.0.0.1", "127.0.0.1", "stampante-cucina", "printer.local"])(
    "accetta %s",
    (host) => {
      expect(printerHostSchema.safeParse(host).success).toBe(true);
    },
  );

  it.each(["", "192.168.1", "192.168.1.256", "192.168.1.1.1", "http://192.168.1.1", "ip stampante"])(
    "rifiuta %s",
    (host) => {
      expect(printerHostSchema.safeParse(host).success).toBe(false);
    },
  );

  it("toglie gli spazi ai lati", () => {
    expect(printerHostSchema.parse(" 192.168.1.200 ")).toBe("192.168.1.200");
  });
});

describe("updatePrinterSchema", () => {
  it("accetta solo IP e porta", () => {
    expect(updatePrinterSchema.safeParse({ host: "192.168.1.200", port: 9100 }).success).toBe(true);
  });

  it("rifiuta porte fuori intervallo", () => {
    expect(updatePrinterSchema.safeParse({ port: 0 }).success).toBe(false);
    expect(updatePrinterSchema.safeParse({ port: 70000 }).success).toBe(false);
  });
});

describe("analyticSplitSchema", () => {
  const checkId = "7f9c1c2e-3b4a-4d5e-8f60-123456789abc";
  const lineId = "0b1f6a52-9d3c-4e7a-a1b2-c3d4e5f60718";

  it("accetta righe coperto per persona e singole unità (non solo UUID)", () => {
    const parsed = analyticSplitSchema.safeParse({
      checks: [
        { id: checkId, label: "Conto 1", lineIds: ["__cover_charge__#1", `${lineId}#u2`, lineId] },
        { id: "8a0d2d3f-4c5b-4e6f-9071-23456789abcd", label: "Conto 2", lineIds: ["__cover_charge__#2"] },
      ],
    });
    expect(parsed.success).toBe(true);
  });

  it("rifiuta id di riga vuoti", () => {
    const parsed = analyticSplitSchema.safeParse({
      checks: [
        { id: checkId, label: "Conto 1", lineIds: [""] },
        { id: "8a0d2d3f-4c5b-4e6f-9071-23456789abcd", label: "Conto 2", lineIds: [] },
      ],
    });
    expect(parsed.success).toBe(false);
  });
});
