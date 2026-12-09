import type { FiscalOrderInput } from "../types.js";

/**
 * Costruttore dei documenti SF20 per axonFPiD / Hydra II RT.
 *
 * La sintassi qui sotto è ricavata dagli esempi del Pannello del Tecnico
 * (foto del 11/11/2026) e dalla configurazione letta dall'RT di Caserta
 * (Configurazione.TXT). I punti MARCATI "DA VERIFICARE" non sono confermati
 * dal protocollo ufficiale: vanno controllati con una prova controllata
 * (locale chiuso, importo minimo, poi storno) prima dell'uso in servizio.
 */

export interface Sf20Config {
  /** Reparto RT per aliquota IVA. Default RT Caserta: 10% → 1, 22% → 2, 4% → 3. */
  repartoByVat: Record<number, number>;
  /** Riga di identificazione (es. "I/12345678/0/"). DA VERIFICARE: se vuota viene omessa. */
  identLine?: string;
  /** Lunghezza massima della descrizione di riga. DA VERIFICARE sull'RT. */
  maxDescriptionLength: number;
  /** Ultimo campo della riga di vendita: 0 = bene, 1 = servizio. DA VERIFICARE per la ristorazione. */
  serviceFlag: 0 | 1;
  /** Se true il pagamento contanti porta l'importo consegnato (l'RT calcola il resto). DA VERIFICARE. */
  cashSendsReceived: boolean;
}

export const DEFAULT_SF20_CONFIG: Sf20Config = {
  repartoByVat: { 10: 1, 22: 2, 4: 3 },
  identLine: undefined,
  maxDescriptionLength: 32,
  serviceFlag: 0,
  cashSendsReceived: false,
};

/** Numero pagamento e tipo sull'RT di Caserta (da Configurazione.TXT). */
const PAYMENTS = {
  CASH: { n: 1, type: "PC", sub: "" },
  POS: { n: 4, type: "PE", sub: "" },
  SATISPAY: { n: 4, type: "PE", sub: "" },
  MEAL_VOUCHER: { n: 3, type: "NR", sub: "TKT" },
} as const;

export class Sf20BuildError extends Error {}

const cents = (n: number): number => Math.round(n * 100);

/** Prezzo con punto decimale e due cifre. */
export function formatPrice(amount: number): string {
  return (cents(amount) / 100).toFixed(2);
}

/** Quantità con punto decimale, fino a 3 cifre, senza zeri inutili. */
export function formatQuantity(qty: number): string {
  return String(Math.round(qty * 1000) / 1000);
}

/** Descrizione sicura per l'RT: solo ASCII, niente "/" né ";", lunghezza limitata. */
export function sanitizeDescription(text: string, maxLength: number): string {
  const ascii = text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f/;]/g, " ")
    .replace(/[^\x20-\x7e]/g, "?")
    .replace(/\s+/g, " ")
    .trim();
  return (ascii || "ARTICOLO").slice(0, maxLength).trim();
}

/** Riga pronta per l'RT: prezzo unitario in centesimi, quantità intera quando possibile. */
export interface Sf20Item {
  name: string;
  quantity: number;
  unitCents: number;
  vatRate: number;
}

/**
 * Scarto ammesso tra righe e pagamenti dovuto agli arrotondamenti della cassa: totale
 * arrotondato ai 5 centesimi (fino a 4 cent) e prezzi unitari riscalati al centesimo
 * (mezzo centesimo per unità). Oltre questo scarto i dati non quadrano davvero.
 */
function roundingToleranceCents(lines: FiscalOrderInput["lines"]): number {
  const units = lines.reduce((s, l) => s + Math.ceil(Math.abs(l.quantity)), 0);
  return 5 + Math.ceil(units / 2);
}

/**
 * Prepara le righe per l'RT in modo che la loro somma sia ESATTAMENTE quella incassata.
 *
 * La cassa manda lo sconto in euro come riga negativa ("Sconto") e prezzi unitari
 * riscalati e arrotondati: l'RT rifiuta i prezzi negativi o a zero e un documento in cui
 * righe e pagamenti differiscono anche di un centesimo. Finché il comando SF20 di sconto
 * non è noto, lo sconto e i centesimi di arrotondamento vengono distribuiti sulle righe in
 * proporzione al loro importo (metodo dei resti più grandi). Se una riga con quantità > 1
 * non si divide in parti uguali diventa due righe (es. 2 × 6,33 e 1 × 6,34). Le righe che
 * restano a 0 € (piatti in omaggio) non vanno sull'RT.
 *
 * @param targetCents totale incassato; se assente vale la somma delle righe (sconti compresi).
 */
export function fitLinesToTotal(lines: FiscalOrderInput["lines"], targetCents?: number): Sf20Item[] {
  for (const l of lines) {
    if (!Number.isFinite(l.quantity) || !Number.isFinite(l.unitPrice) || !(l.quantity > 0)) {
      throw new Sf20BuildError(`Riga non valida: ${l.name}`);
    }
  }
  const positive = lines
    .map((l) => ({ line: l, cents: Math.round(l.quantity * cents(l.unitPrice)) }))
    .filter((x) => x.cents > 0);
  if (positive.length === 0) throw new Sf20BuildError("Scontrino senza righe con importo");

  const netCents = lines.reduce((s, l) => s + Math.round(l.quantity * cents(l.unitPrice)), 0);
  const target = targetCents ?? netCents;
  if (!(target > 0)) throw new Sf20BuildError("Totale dello scontrino nullo o negativo");
  if (Math.abs(target - netCents) > roundingToleranceCents(lines)) {
    throw new Sf20BuildError(
      `Pagamenti (${(target / 100).toFixed(2)}) diversi dal totale righe (${(netCents / 100).toFixed(2)})`,
    );
  }

  // Ripartizione del totale sulle righe positive, al centesimo.
  const positiveCents = positive.reduce((s, x) => s + x.cents, 0);
  const shares = positive.map((x, i) => {
    const exact = (x.cents * target) / positiveCents;
    return { i, cents: Math.floor(exact), frac: exact - Math.floor(exact) };
  });
  let rest = target - shares.reduce((s, x) => s + x.cents, 0);
  for (const share of [...shares].sort((a, b) => b.frac - a.frac || a.i - b.i)) {
    if (rest <= 0) break;
    share.cents += 1;
    rest -= 1;
  }

  const items: Sf20Item[] = [];
  for (const share of shares) {
    const { line } = positive[share.i]!;
    const amount = share.cents;
    if (amount <= 0) continue;
    const q = line.quantity;
    if (!Number.isInteger(q)) {
      // Quantità frazionaria (es. a peso): una riga sola con l'importo esatto.
      items.push({ name: line.name, quantity: 1, unitCents: amount, vatRate: line.vatRate });
      continue;
    }
    const unit = Math.floor(amount / q);
    const extra = amount - unit * q; // unità che costano un centesimo in più
    if (unit > 0 && q - extra > 0) {
      items.push({ name: line.name, quantity: q - extra, unitCents: unit, vatRate: line.vatRate });
    }
    if (extra > 0) {
      items.push({ name: line.name, quantity: extra, unitCents: unit + 1, vatRate: line.vatRate });
    }
  }
  return items;
}

/** Righe SF20 di un documento commerciale (scontrino). Una riga per comando. */
export function buildReceiptLines(
  order: FiscalOrderInput,
  config: Sf20Config = DEFAULT_SF20_CONFIG,
): string[] {
  if (order.documentType === "INVOICE") {
    throw new Sf20BuildError(
      "Fattura sull'RT non ancora abilitata: serve la conferma del comando e di come lo gestisce oggi la cassa",
    );
  }
  if (order.documentType === "TRAINING") {
    throw new Sf20BuildError("Documento di prova non supportato sull'RT reale (emetterebbe un documento fiscale)");
  }
  if (order.lines.length === 0) {
    throw new Sf20BuildError("Scontrino senza righe");
  }

  const splits =
    order.paymentSplits && order.paymentSplits.length > 0 ? order.paymentSplits : undefined;
  const items = fitLinesToTotal(
    order.lines,
    splits ? splits.reduce((s, p) => s + cents(p.amount), 0) : undefined,
  );

  const out: string[] = [];
  if (config.identLine) out.push(config.identLine);

  let totalCents = 0;
  for (const item of items) {
    const reparto = config.repartoByVat[item.vatRate];
    if (reparto === undefined) {
      throw new Sf20BuildError(`Nessun reparto RT per l'aliquota IVA ${item.vatRate}%`);
    }
    totalCents += item.quantity * item.unitCents;
    const descr = sanitizeDescription(item.name, config.maxDescriptionLength);
    out.push(
      `3/S/${descr}//${formatQuantity(item.quantity)}/${formatPrice(item.unitCents / 100)}/${reparto}/${item.vatRate}///${config.serviceFlag}/`,
    );
  }

  out.push("U/");

  const payments = splits ?? [
    {
      paymentMethod: order.paymentMethod,
      amount: totalCents / 100,
      amountReceived: order.amountReceived,
    },
  ];

  let paidCents = 0;
  for (const split of payments) {
    const pay = (PAYMENTS as Record<string, { n: number; type: string; sub: string } | undefined>)[
      split.paymentMethod
    ];
    if (!pay) {
      throw new Sf20BuildError(`Metodo di pagamento non supportato sull'RT: ${split.paymentMethod}`);
    }
    paidCents += cents(split.amount);
    const shown =
      config.cashSendsReceived && split.paymentMethod === "CASH" && split.amountReceived != null
        ? Math.max(split.amountReceived, split.amount)
        : split.amount;
    out.push(`5/${pay.n}/${formatPrice(shown)}////${pay.type}/${pay.sub}/`);
  }

  if (paidCents !== totalCents) {
    throw new Sf20BuildError(
      `Pagamenti (${(paidCents / 100).toFixed(2)}) diversi dal totale righe (${(totalCents / 100).toFixed(2)})`,
    );
  }
  return out;
}

/** Testo del file TXT da consegnare ad axonFPiD (righe separate da CRLF). */
export function buildReceiptDocument(
  order: FiscalOrderInput,
  config: Sf20Config = DEFAULT_SF20_CONFIG,
): string {
  return buildReceiptLines(order, config).join("\r\n") + "\r\n";
}
