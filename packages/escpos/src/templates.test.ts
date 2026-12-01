import { describe, expect, it } from "vitest";
import { CMD_LINE_GAP, stripEscPos } from "./commands.js";
import {
  buildCallCourseTicket,
  buildCancelTicket,
  buildCashSessionReportTicket,
  buildGeneralTicket,
  buildKitchenTicket,
  courseLabel,
  kitchenTicketPreview,
  twoColumnLine,
  wrapWithIndent,
} from "./templates.js";

describe("kitchen ticket", () => {
  it("genera buffer non vuoto", () => {
    const buf = buildKitchenTicket({
      workCenter: "Pizzeria",
      tableLabel: "T3",
      guests: 4,
      operatorName: "Mario",
      lines: [{ name: "Margherita", quantity: 2 }],
    });
    expect(buf.length).toBeGreaterThan(0);
  });

  it("include etichetta ristampa", () => {
    const preview = kitchenTicketPreview({
      workCenter: "Cucina",
      tableLabel: "T1",
      guests: 2,
      operatorName: "Luigi",
      lines: [{ name: "Patatine", quantity: 1 }],
      reprint: true,
    });
    expect(preview).toContain("RISTAMPA");
  });
});

describe("call course ticket", () => {
  it("include intestazione portata", () => {
    const buf = buildCallCourseTicket({
      course: 2,
      tableLabel: "T5",
      guests: 4,
      lines: [{ name: "Carbonara", quantity: 1 }],
    });
    const text = buf.toString("utf-8");
    expect(text).toContain("=== MARCIA SEGUE >1 ===");
    expect(text).not.toContain("PORTATA 2");
  });
});

describe("note del cameriere", () => {
  it("stampa le rimozioni senza + e la nota sotto le varianti", () => {
    const text = stripEscPos(buildKitchenTicket({
      workCenter: "Pizzeria",
      tableLabel: "T2",
      guests: 2,
      operatorName: "Mario",
      lines: [{ name: "Margherita", quantity: 1, variants: ["NO Basilico", "Bufala"], notes: " ben cotta " }],
    }));
    expect(text).toContain("  NO Basilico\n  + Bufala\n  NOTA: ben cotta\n");
  });

  it("non stampa la riga nota se vuota", () => {
    const text = buildCallCourseTicket({
      course: 2,
      tableLabel: "T5",
      guests: 4,
      lines: [{ name: "Carbonara", quantity: 1, notes: "   " }],
    }).toString("latin1");
    expect(text).not.toContain("NOTA");
  });

  it("stampa la nota anche sul ticket chiama portata", () => {
    const text = buildCallCourseTicket({
      course: 2,
      tableLabel: "T5",
      guests: 4,
      lines: [{ name: "Carbonara", quantity: 1, notes: "senza pepe" }],
    }).toString("latin1");
    expect(text).toContain("NOTA: senza pepe");
  });
});

describe("portate Ora / Segue", () => {
  it("usa gli stessi nomi del palmare", () => {
    expect([1, 2, 3, 4].map(courseLabel)).toEqual(["ORA", "SEGUE >1", "SEGUE >2", "DOLCE"]);
  });

  it("divide la comanda per portata e marca solo le portate in attesa", () => {
    const text = stripEscPos(buildKitchenTicket({
      workCenter: "Pizzeria",
      tableLabel: "4",
      guests: 3,
      operatorName: "Mario",
      hold: true,
      lines: [
        { name: "Margherita", quantity: 1, course: 2, hold: true },
        { name: "French Fries", quantity: 1, course: 1 },
        { name: "Baba Ganoush", quantity: 1, course: 3, hold: true },
      ],
    }));
    expect(text).toContain(
      "-- ORA --\n1 x FRENCH FRIES\n" +
        "-- SEGUE >1 (in attesa) --\n1 x MARGHERITA\n" +
        "-- SEGUE >2 (in attesa) --\n1 x BABA GANOUSH\n",
    );
    expect(text).not.toContain("IN ATTESA / HOLD");
  });

  it("mantiene il formato semplice se ci sono solo piatti Ora", () => {
    const text = stripEscPos(buildKitchenTicket({
      workCenter: "Cucina",
      tableLabel: "1",
      guests: 2,
      operatorName: "Mario",
      lines: [{ name: "French Fries", quantity: 2, course: 1 }],
    }));
    expect(text).not.toContain("-- ORA --");
    expect(text).toContain("2 x FRENCH FRIES");
  });
});

describe("layout comanda reparto", () => {
  const buf = buildKitchenTicket({
    workCenter: "Bar",
    tableLabel: "18",
    guests: 4,
    operatorName: "Mario",
    lines: [{ name: "Raffo Grezza 0,5", quantity: 1 }],
  });

  it("non stampa il nome del reparto", () => {
    expect(stripEscPos(buf)).not.toContain("BAR");
  });

  it("stampa il tavolo in negativo", () => {
    const text = buf.toString("latin1");
    expect(text).toContain("\x1dB\x01 TAVOLO 18 \n\x1dB\x00");
  });

  it("stampa gli articoli in doppia altezza e larghezza", () => {
    const gap = CMD_LINE_GAP.toString("latin1");
    expect(buf.toString("latin1")).toContain(`\x1d!\x111 x RAFFO GREZZA 0,5\n${gap}\x1d!\x00`);
  });

  it("il numero del tavolo è in triplo se entra in 16 colonne", () => {
    expect(buf.toString("latin1")).toContain("\x1d!\x22\x1dB\x01 TAVOLO 18 \n\x1dB\x00");
  });

  it("varianti e note sono in doppia altezza (48 colonne)", () => {
    const withNotes = buildKitchenTicket({
      workCenter: "Pizzeria",
      tableLabel: "T2",
      guests: 2,
      operatorName: "Mario",
      lines: [{ name: "Margherita", quantity: 1, variants: ["NO Basilico"], notes: "ben cotta" }],
    });
    const gap = CMD_LINE_GAP.toString("latin1");
    expect(withNotes.toString("latin1")).toContain(
      `\x1d!\x01  NO Basilico\n${gap}  NOTA: ben cotta\n${gap}\x1d!\x00`,
    );
  });

  it("un nome lungo va a capo a 24 colonne con rientro", () => {
    const long = buildKitchenTicket({
      workCenter: "Cucina",
      tableLabel: "T2",
      guests: 2,
      operatorName: "Mario",
      lines: [{ name: "Spaghetti alla chitarra con vongole veraci e pomodorini", quantity: 2 }],
    });
    const rows = stripEscPos(long)
      .split("\n")
      .filter((r) => r.startsWith("2 x ") || r.startsWith("    "));
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.every((r) => r.length <= 24)).toBe(true);
  });

  it("chiude con data/ora e Fine Comanda a tutta larghezza", () => {
    const text = stripEscPos(buf);
    expect(text).toMatch(/Data: \d{2}\/\d{2}\/\d{4}  Ora: \d{2}:\d{2}\n/);
    const fine = text.split("\n").find((l) => l.includes("Fine Comanda"))!;
    expect(fine).toHaveLength(48);
    expect(fine.startsWith("-")).toBe(true);
  });
});

describe("comanda generale", () => {
  const text = stripEscPos(
    buildGeneralTicket({
      tableLabel: "12",
      guests: 4,
      operatorName: "Mario",
      sections: [
        { workCenter: "BAR", lines: [{ name: "Birra Bionda 33cl", quantity: 2 }] },
        {
          workCenter: "PIZZERIA",
          lines: [{ name: "Margherita", quantity: 1, course: 2, hold: true, notes: "ben cotta" }],
        },
      ],
    }),
  );

  it("ha titolo, tavolo e una sezione per reparto con le portate", () => {
    expect(text).toContain("COMANDA GENERALE\n TAVOLO 12 \n");
    expect(text).toContain(" BAR \n2 x BIRRA BIONDA 33CL\n");
    expect(text).toContain(" PIZZERIA \n-- SEGUE >1 (in attesa) --\n1 x MARGHERITA\n  NOTA: ben cotta\n");
  });

  it("conta gli articoli di tutti i reparti", () => {
    expect(text).toContain("Articoli: 3\n");
    expect(text).toContain("Fine Comanda");
  });
});

describe("report chiusura cassa", () => {
  it("allinea importo a destra su 48 colonne", () => {
    const line = twoColumnLine("Contanti attesi", 150);
    expect(line).toHaveLength(48);
    expect(line.endsWith("€ 150.00")).toBe(true);
    expect(twoColumnLine("Scostamento contanti", -2)).toMatch(/-€ 2\.00$/);
  });

  it("tronca etichette troppo lunghe senza superare la larghezza", () => {
    expect(twoColumnLine("x".repeat(80), 1234.5)).toHaveLength(48);
  });

  it("stampa titolo, sezioni, nota e taglio", () => {
    const text = stripEscPos(
      buildCashSessionReportTicket({
        title: "CHIUSURA CASSA CENA",
        subtitle: "15/01/2026",
        sections: [[{ label: "INCASSI" }, { label: "Contanti", amount: 50 }]],
        notes: "resto sbagliato",
        footer: ["Chiusa: 23:40 - Anna Cassa"],
      }),
    );
    expect(text).toContain("CHIUSURA CASSA CENA");
    expect(text).toContain("NOTA: resto sbagliato");
    expect(text).toContain("*** DOCUMENTO NON FISCALE ***");
  });
});

describe("a capo a 48 colonne (T8)", () => {
  it("rientra le righe successive sotto il testo", () => {
    const rows = wrapWithIndent(
      "senza cipolla e con la mozzarella ben cotta, impasto integrale per il bambino",
      "  NOTA: ",
    );
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.every((r) => r.length <= 48)).toBe(true);
    expect(rows[0]?.startsWith("  NOTA: senza")).toBe(true);
    expect(rows[1]?.startsWith("        ")).toBe(true);
    expect(rows[1]?.[8]).not.toBe(" ");
  });

  it("spezza le parole più lunghe della riga e lascia intatte le righe corte", () => {
    expect(wrapWithIndent("MARGHERITA", "2 x ")).toEqual(["2 x MARGHERITA"]);
    const long = wrapWithIndent("X".repeat(60), "1 x ");
    expect(long.every((r) => r.length <= 48)).toBe(true);
    expect(long.join("").replace(/[ 1x]/g, "")).toHaveLength(60);
  });
});

describe("ticket annullo piatto", () => {
  const base = { tableLabel: "T4", operatorName: "Mario", authorizedBy: "Mario" };

  it("tavolo in triplo e piatti in doppia larghezza/altezza come la comanda", () => {
    const buf = buildCancelTicket({ ...base, itemName: "Margherita", quantity: 2 });
    expect(buf.includes(Buffer.from([0x1d, 0x21, 0x22]))).toBe(true); // GS ! 0x22: triplo (tavolo)
    expect(buf.includes(Buffer.from([0x1d, 0x21, 0x11]))).toBe(true); // GS ! 0x11: doppio
    expect(buf.includes(Buffer.from([0x1d, 0x21, 0x01]))).toBe(true); // GS ! 0x01: righe di servizio
    const text = stripEscPos(buf);
    expect(text).toContain("ANNULLO PIATTO");
    expect(text).toContain("TAVOLO T4");
    expect(text).toContain("2 x MARGHERITA");
  });

  it("storno multiplo: tutti i piatti sullo stesso ticket e nome lungo a capo su 24 colonne", () => {
    const buf = buildCancelTicket({
      ...base,
      itemName: "",
      quantity: 0,
      items: [
        { name: "Pizza Uno", quantity: 1 },
        { name: "Pizza con nome molto lungo da andare a capo", quantity: 3 },
      ],
    });
    const rows = stripEscPos(buf).split("\n");
    expect(rows).toContain("1 x PIZZA UNO");
    const longRows = rows.filter((r) => /NOME|LUNGO|CAPO|ANDARE/.test(r));
    expect(longRows.length).toBeGreaterThan(1);
    expect(longRows.every((r) => r.length <= 24)).toBe(true);
  });
});
