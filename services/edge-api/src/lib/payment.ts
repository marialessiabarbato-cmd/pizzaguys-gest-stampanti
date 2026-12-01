import { printQueued } from "./print-queue.js";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createMockReceipt, roundToFiveCents } from "@pizzaguys/fiscal";
import type { MockReceipt } from "@pizzaguys/fiscal";
import { formatMockReceiptText } from "@pizzaguys/fiscal";
import type { FiscalDocumentType, InvoiceCustomer, PaymentMethod, PaymentSplit, WsEnvelope } from "@pizzaguys/types";
import type { EdgeDatabase } from "@pizzaguys/edge-db";
import { printers } from "@pizzaguys/edge-db";
import { buildReceiptCopyTicket } from "@pizzaguys/escpos";
import { createHardwareBridge } from "@pizzaguys/hardware-bridge";
import {
  billLinesForCheck,
  billToReceiptLines,
  DISCOUNT_LINE_ID,
  FULL_MEAL_RECEIPT_LABEL,
  type BillLine,
} from "./bill.js";
import { getCounterOrder, markCounterOrderPaid } from "./counter-order.js";
import { consolidateBillForTable } from "./cover-charge.js";
import {
  enrichBillLinesForReport,
  recordDayTransaction,
  resolveServiceType,
} from "./day-report-ledger.js";
import {
  persistFiscalDocument,
  serviceTypeLabel,
} from "./fiscal-document-archive.js";
import {
  clearPendingReceipt,
  clearRomanSplit,
  clearTableOrders,
  completePaymentRequest,
  getAnalyticSplit,
  getOrderByTable,
  getPendingReceipt,
  getRomanSplit,
  getSubmittedOrdersByTable,
  markAnalyticCheckPaid,
  recordRomanSharePaid,
  setPendingReceipt,
  setTableFree,
  setTableOperational,
} from "./runtime.js";
import { reportPrintFailures } from "./print-alerts.js";
import { CASH_SESSION_CLOSED, getOpenCashSession } from "./cash-session.js";
import { broadcast } from "./ws-hub.js";
import { issueElectronicInvoice } from "./invoice.js";

const PRINT_DIR = process.env.MOCK_PRINT_DIR ?? "./tmp/prints";
const hardware = createHardwareBridge({ printDir: PRINT_DIR });

async function writeReceiptFiles(
  receipt: MockReceipt,
  meta?: {
    tableLabel?: string;
    guests?: number;
    operatorName?: string;
    amountReceived?: number;
    paymentSplits?: PaymentSplit[];
  },
) {
  await mkdir(PRINT_DIR, { recursive: true });
  const stamp = Date.now();
  const jsonPath = join(PRINT_DIR, `${stamp}-receipt-${receipt.id}.json`);
  const txtPath = join(PRINT_DIR, `${stamp}-receipt-${receipt.id}.txt`);
  await writeFile(jsonPath, JSON.stringify(receipt, null, 2));
  await writeFile(txtPath, formatMockReceiptText(receipt, meta));
  return { jsonPath, txtPath };
}

/** RECEIPT_COPY_PRINT=true: a ogni incasso stampa una copia non fiscale sulla stampante Bar. */
const RECEIPT_COPY_PRINT = process.env.RECEIPT_COPY_PRINT === "true";

async function printReceiptCopy(
  edgeDb: EdgeDatabase,
  receipt: MockReceipt,
  meta: Parameters<typeof formatMockReceiptText>[1],
) {
  return printNonFiscalCopy(edgeDb, formatMockReceiptText(receipt, meta), `receipt-copy-${receipt.id}`);
}

/** Copia non fiscale (testo dello scontrino) sulla stampante Bar, o sulla prima attiva. */
export async function printNonFiscalCopy(
  edgeDb: EdgeDatabase,
  receiptText: string,
  jobId: string,
  tableLabel = "",
) {
  const printer =
    edgeDb.select().from(printers).all().find((p) => p.enabled && p.workCenter === "BAR") ??
    edgeDb.select().from(printers).all().find((p) => p.enabled);
  const payload = buildReceiptCopyTicket({ receiptText });
  return printQueued(edgeDb, {
    kind: "COPIA_SCONTRINO",
    tableLabel: tableLabel,
    printerId: printer?.id ?? "cassa",
    label: jobId,
    payload: payload,
  });
}

export interface ExecutePaymentParams {
  edgeDb: EdgeDatabase;
  tableId: string;
  locationId: string;
  paymentMethod?: PaymentMethod;
  paymentSplits?: PaymentSplit[];
  amountReceived?: number;
  splitMode?: "FULL" | "ROMAN" | "ANALYTIC";
  checkId?: string;
  paymentRequestId?: string;
  documentType?: FiscalDocumentType;
  invoiceCustomer?: InvoiceCustomer;
  fullMealReceipt?: boolean;
  guests?: number;
  operatorId: string;
  operatorName: string;
  tableLabel: string;
  isVirtual?: boolean;
  virtualType?: string | null;
  /**
   * Completa un incasso il cui scontrino è già uscito sull'RT (esito prima incerto, poi confermato
   * da un responsabile): non riemette lo scontrino, registra solo l'incasso.
   */
  resumePendingId?: string;
}

export interface ExecutePaymentResult {
  ok: true;
  receipt: MockReceipt;
  receiptPath: string;
  change?: number;
  tableFreed: boolean;
  romanSplitComplete?: boolean;
  analyticSplitComplete?: boolean;
  paidShares?: number;
  totalShares?: number;
  paidCheckId?: string;
  invoice?: {
    id: string;
    invoiceNumber: string;
    jsonPath: string;
    xmlPath: string;
    syncQueued: boolean;
  };
}

function primaryPaymentMethod(splits: PaymentSplit[]): PaymentMethod {
  if (splits.some((s) => s.paymentMethod === "MEAL_VOUCHER")) return "MEAL_VOUCHER";
  if (splits.length === 1) return splits[0]!.paymentMethod;
  return splits[0]!.paymentMethod;
}

function normalizePaymentSplits(
  payAmount: number,
  params: Pick<ExecutePaymentParams, "paymentMethod" | "paymentSplits" | "amountReceived">,
): { ok: true; splits: PaymentSplit[]; primary: PaymentMethod } | { ok: false; error: string } {
  if (params.paymentSplits?.length) {
    const total = Math.round(params.paymentSplits.reduce((s, p) => s + p.amount, 0) * 100) / 100;
    if (Math.abs(total - payAmount) > 0.01) {
      return { ok: false, error: "La somma dei pagamenti non coincide con il totale" };
    }
    for (const split of params.paymentSplits) {
      if (split.paymentMethod === "CASH") {
        if (split.amountReceived == null) {
          return { ok: false, error: "Importo contanti obbligatorio per la quota in contanti" };
        }
        if (split.amountReceived < split.amount) {
          return { ok: false, error: "Importo contanti insufficiente" };
        }
      }
    }
    return {
      ok: true,
      splits: params.paymentSplits,
      primary: primaryPaymentMethod(params.paymentSplits),
    };
  }
  if (!params.paymentMethod) {
    return { ok: false, error: "Metodo di pagamento richiesto" };
  }
  return {
    ok: true,
    splits: [
      {
        paymentMethod: params.paymentMethod,
        amount: payAmount,
        amountReceived:
          params.paymentMethod === "CASH" ? params.amountReceived : undefined,
      },
    ],
    primary: params.paymentMethod,
  };
}

/** Annulla un documento sull'RT. Sul dispositivo vero può non essere abilitato: vedi `unsupported`. */
export function voidReceiptOnRt(receiptId: string, reason?: string) {
  return hardware.voidReceipt(receiptId, reason);
}

/** Tavoli con un incasso in corso: un secondo colpo sullo stesso tavolo viene rifiutato. */
const paymentsInFlight = new Set<string>();
/** Ultimo incasso riuscito per tavolo: serve a fermare il "doppio clic" che arriva a incasso già concluso. */
const recentPayments = new Map<string, { key: string; at: number }>();
const DUPLICATE_PAYMENT_WINDOW_MS = 8_000;

function paymentGuardKey(params: ExecutePaymentParams): string {
  // Per lo split romano ogni quota è un incasso diverso: la chiave cambia con le quote già pagate.
  const quota = getRomanSplit(params.tableId)?.paidShares ?? "-";
  return [params.splitMode ?? "FULL", params.checkId ?? "-", params.documentType ?? "RECEIPT", quota].join("|");
}

/** Per i test: azzera le protezioni anti-doppio incasso. */
export function resetPaymentGuards() {
  paymentsInFlight.clear();
  recentPayments.clear();
}

export async function executeTablePayment(
  params: ExecutePaymentParams,
): Promise<ExecutePaymentResult | { ok: false; error: string; status?: number; code?: string }> {
  if (paymentsInFlight.has(params.tableId)) {
    return {
      ok: false,
      error: "Incasso già in corso su questo tavolo: attendi la fine dell'operazione",
      status: 409,
      code: "PAYMENT_IN_PROGRESS",
    };
  }
  const recent = recentPayments.get(params.tableId);
  if (recent && recent.key === paymentGuardKey(params) && Date.now() - recent.at < DUPLICATE_PAYMENT_WINDOW_MS) {
    return {
      ok: false,
      error: "Questo incasso è appena stato registrato: non è stato emesso un secondo scontrino",
      status: 409,
      code: "PAYMENT_DUPLICATE",
    };
  }
  paymentsInFlight.add(params.tableId);
  try {
    const result = await executeTablePaymentUnguarded(params);
    if (result.ok) {
      recentPayments.set(params.tableId, { key: paymentGuardKey(params), at: Date.now() });
    }
    return result;
  } finally {
    paymentsInFlight.delete(params.tableId);
  }
}

async function executeTablePaymentUnguarded(
  params: ExecutePaymentParams,
): Promise<ExecutePaymentResult | { ok: false; error: string; status?: number; code?: string }> {
  // Unico punto per REST e WebSocket (conferma pagamento palmare, scontrino da cassa).
  // L'incasso appartiene alla sessione di cassa aperta, decisa qui e non dal client.
  const cashSession = getOpenCashSession(params.edgeDb);
  if (!cashSession) {
    return { ok: false, ...CASH_SESSION_CLOSED, status: 409 };
  }

  const pending = getPendingReceipt(params.tableId);
  if (pending && params.resumePendingId !== pending.id) {
    return {
      ok: false,
      error:
        "Incasso da verificare: l'RT non ha risposto e lo scontrino potrebbe essere già uscito. " +
        "Controlla l'RT e chiedi a un responsabile di confermare l'esito prima di incassare di nuovo",
      status: 409,
      code: "RECEIPT_PENDING_VERIFICATION",
    };
  }
  if (params.resumePendingId && (!pending || !pending.confirmedIssued)) {
    return {
      ok: false,
      error: "Nessuna conferma dello scontrino emesso: non si può completare l'incasso",
      status: 409,
      code: "RECEIPT_PENDING_NOT_CONFIRMED",
    };
  }

  const bill = consolidateBillForTable(params.edgeDb, params.tableId);
  if (bill.lines.length === 0) {
    return { ok: false, error: "Nessuna voce da pagare", status: 400 };
  }

  const roman = getRomanSplit(params.tableId);
  const analytic = getAnalyticSplit(params.tableId);
  const isRoman = params.splitMode === "ROMAN" && roman != null;
  const isAnalytic = params.splitMode === "ANALYTIC" && analytic != null;

  const docType = params.documentType ?? "RECEIPT";

  if (params.fullMealReceipt && docType !== "INVOICE") {
    return {
      ok: false,
      error: "Pasto completo disponibile solo in fattura",
      status: 400,
    };
  }
  if (params.fullMealReceipt && (isRoman || isAnalytic)) {
    return {
      ok: false,
      error: "Pasto completo disponibile solo su pagamento intero del tavolo",
      status: 400,
    };
  }
  // Contanti + POS è ammesso anche sulla singola quota/conto; il buono pasto misto resta solo sul tavolo intero.
  if (
    params.paymentSplits?.some((s) => s.paymentMethod === "MEAL_VOUCHER") &&
    params.paymentSplits.length > 1 &&
    (isRoman || isAnalytic)
  ) {
    return {
      ok: false,
      error: "Buono pasto misto non disponibile con split conto",
      status: 400,
    };
  }


  let payAmount = bill.total;
  let receiptLines: ReturnType<typeof billToReceiptLines>;

  if (isRoman && roman) {
    if (roman.paidShares >= roman.shares) {
      return { ok: false, error: "Split romano già completato", status: 400 };
    }
    payAmount = roman.shareAmounts[roman.paidShares] ?? bill.total;
    // Ogni quota è un documento a sé per l'importo incassato, senza elenco dei piatti: una sola
    // riga con la quota esatta (nessun prezzo riscalato, nessuno scarto di centesimi).
    const romanLabel = `Quota conto alla romana ${roman.paidShares + 1}/${roman.shares}`;
    receiptLines = billToReceiptLines(bill, payAmount, undefined, {
      fullMeal: true,
      fullMealLabel: romanLabel,
    });
    if (receiptLines.length === 0) {
      receiptLines = [{ name: romanLabel, quantity: 1, unitPrice: payAmount, vatRate: 10 }];
    }
  } else if (isAnalytic && analytic && params.checkId) {
    const check = analytic.checks.find((c) => c.id === params.checkId);
    if (!check) return { ok: false, error: "Conto non trovato", status: 404 };
    if (check.paid) return { ok: false, error: "Conto già pagato", status: 400 };
    const checkLines = billLinesForCheck(bill, params.checkId);
    if (checkLines.length === 0) {
      return { ok: false, error: "Nessuna riga nel conto selezionato", status: 400 };
    }
    payAmount = roundToFiveCents(checkLines.reduce((s, l) => s + l.lineTotal, 0));
    receiptLines = billToReceiptLines(bill, payAmount, checkLines);
  } else {
    // Pagamento intero del tavolo. Con uno split analitico già incassato in parte paga il resto
    // (le righe dei conti pagati non sono più nel conto).
    payAmount = roundToFiveCents(payAmount);
    const useFullMeal = params.fullMealReceipt && docType === "INVOICE";
    receiptLines = billToReceiptLines(
      bill,
      payAmount,
      undefined,
      useFullMeal ? { fullMeal: true, fullMealLabel: FULL_MEAL_RECEIPT_LABEL } : undefined,
    );
  }

  if (docType === "INVOICE" && !params.invoiceCustomer) {
    return { ok: false, error: "Dati cliente obbligatori per fattura", status: 400 };
  }

  // Conto azzerato (sconto 100% / omaggio): nessun incasso. Si registra un documento di omaggio
  // locale; l'RT non emette scontrini a 0 € (da confermare con il commercialista).
  const isZeroTotal = payAmount <= 0;
  if (isZeroTotal && docType === "INVOICE") {
    return { ok: false, error: "Fattura non emettibile su un conto a € 0,00", status: 400 };
  }
  if (isZeroTotal && isRoman) {
    return { ok: false, error: "Nessun importo da dividere alla romana", status: 400 };
  }
  let zeroSourceLines: BillLine[] = [];
  if (isZeroTotal) {
    const base = isAnalytic && params.checkId ? billLinesForCheck(bill, params.checkId) : bill.lines;
    zeroSourceLines = base.filter((l) => l.id !== DISCOUNT_LINE_ID);
    if (zeroSourceLines.length === 0) {
      return { ok: false, error: "Nessuna voce da registrare", status: 400 };
    }
    receiptLines = zeroSourceLines.map((l) => ({
      name: l.name,
      quantity: l.quantity,
      unitPrice: 0,
      vatRate: 10 as const,
    }));
  }

  const normalized: ReturnType<typeof normalizePaymentSplits> = isZeroTotal
    ? { ok: true, splits: [{ paymentMethod: "OTHER", amount: 0 }], primary: "OTHER" }
    : normalizePaymentSplits(payAmount, params);
  if (!normalized.ok) {
    return { ok: false, error: normalized.error, status: 400 };
  }
  const paymentSplits = normalized.splits;
  const paymentMethod = normalized.primary;
  const cashSplit = paymentSplits.find((s) => s.paymentMethod === "CASH");

  const receiptResult = isZeroTotal
    ? {
        success: true as const,
        receipt: {
          ...createMockReceipt({
            locationId: params.locationId,
            tableId: params.tableId,
            paymentMethod,
            documentType: "RECEIPT",
            lines: receiptLines,
          }),
          id: `OMAGGIO-${randomUUID().slice(0, 8).toUpperCase()}`,
          fiscalNote: "OMAGGIO - SCONTO 100% - DOCUMENTO NON FISCALE",
        },
        error: undefined,
      }
    : pending?.confirmedIssued
      ? {
          // Scontrino già uscito sull'RT (confermato da un responsabile): non si riemette.
          success: true as const,
          receipt: {
            ...createMockReceipt({
              locationId: params.locationId,
              tableId: params.tableId,
              paymentMethod,
              documentType: params.documentType ?? "RECEIPT",
              lines: receiptLines,
              amountReceived: cashSplit?.amountReceived,
              paymentSplits,
            }),
            id: pending.rtRef,
          },
          error: undefined,
          uncertain: undefined,
          pendingRef: undefined,
        }
      : await hardware.emitReceipt({
          locationId: params.locationId,
          tableId: params.tableId,
          paymentMethod,
          documentType: params.documentType ?? "RECEIPT",
          lines: receiptLines,
          amountReceived: cashSplit?.amountReceived,
          paymentSplits,
        });

  if (pending?.confirmedIssued && Math.abs(payAmount - pending.amount) > 0.005) {
    return {
      ok: false,
      error: `L'importo (€ ${payAmount.toFixed(2)}) non coincide con quello dello scontrino già emesso (€ ${pending.amount.toFixed(2)})`,
      status: 409,
      code: "RECEIPT_PENDING_AMOUNT_MISMATCH",
    };
  }

  if (!receiptResult.success && receiptResult.uncertain) {
    // L'RT non ha risposto: lo scontrino potrebbe essere uscito. Si blocca il tavolo per nuovi
    // incassi (niente doppio scontrino) finché un responsabile non controlla l'RT.
    setPendingReceipt({
      id: randomUUID(),
      tableId: params.tableId,
      tableLabel: params.tableLabel,
      amount: payAmount,
      rtRef: receiptResult.pendingRef ?? "RT-?",
      splitMode: params.splitMode,
      checkId: params.checkId,
      createdAt: new Date().toISOString(),
      reason: receiptResult.error ?? "L'RT non ha risposto",
    });
    return {
      ok: false,
      error:
        "L'RT non ha risposto: lo scontrino potrebbe essere già uscito. L'incasso NON è stato registrato. " +
        "Controlla l'RT e chiedi a un responsabile di confermare l'esito",
      status: 409,
      code: "RECEIPT_PENDING_VERIFICATION",
    };
  }

  if (!receiptResult.success || !receiptResult.receipt) {
    return { ok: false, error: receiptResult.error ?? "Errore emissione scontrino", status: 500 };
  }

  if (cashSplit) {
    await hardware.openCashDrawer();
  }

  const receiptMeta = {
    tableLabel: params.tableLabel,
    tableCaption: params.isVirtual ? "Ordine" : undefined,
    guests: params.isVirtual ? undefined : params.guests,
    operatorName: params.operatorName,
    amountReceived: cashSplit?.amountReceived,
    paymentSplits,
  };
  const { jsonPath: receiptPath, txtPath: receiptTxtPath } = await writeReceiptFiles(
    receiptResult.receipt,
    receiptMeta,
  );

  if (RECEIPT_COPY_PRINT && docType !== "INVOICE") {
    // In background: una stampante spenta non deve bloccare l'incasso.
    void printReceiptCopy(params.edgeDb, receiptResult.receipt, receiptMeta)
      .then((r) => {
        reportPrintFailures(params.edgeDb, "COPIA_SCONTRINO", params.tableLabel ?? params.tableId, [r]);
      })
      .catch((err) => console.warn("Copia non fiscale non stampata:", err));
  }

  let paidBillLines: BillLine[] = bill.lines;
  if (isAnalytic && params.checkId) {
    paidBillLines = billLinesForCheck(bill, params.checkId);
  } else if (isRoman && bill.total > 0) {
    const ratio = payAmount / bill.total;
    paidBillLines = bill.lines.map((l) => ({
      ...l,
      lineTotal: Math.round(l.lineTotal * ratio * 100) / 100,
    }));
  }

  const saleLines = enrichBillLinesForReport(params.edgeDb, params.tableId, {
    ...bill,
    lines: paidBillLines,
  });
  const submitted = getSubmittedOrdersByTable(params.tableId);
  const draft = getOrderByTable(params.tableId);
  const channel = submitted[0]?.channel ?? draft?.channel ?? "TABLE";
  const closureDate = cashSession.businessDate;

  const serviceType = resolveServiceType({
    channel,
    tableLabel: params.tableLabel,
    isVirtual: params.isVirtual,
    virtualType: params.virtualType,
    lines: saleLines,
  });

  const counterOrder = getCounterOrder(params.tableId);
  const deliveryBroker = counterOrder?.broker;

  recordDayTransaction(params.edgeDb, closureDate, {
    receiptId: receiptResult.receipt.id,
    at: receiptResult.receipt.issuedAt,
    tableLabel: params.tableLabel,
    tableId: params.tableId,
    serviceType,
    paymentMethod,
    paymentSplits: paymentSplits.length > 1 ? paymentSplits : undefined,
    documentType: params.documentType ?? receiptResult.receipt.documentType ?? "RECEIPT",
    operatorId: params.operatorId,
    operatorName: params.operatorName,
    amount: payAmount,
    lines: saleLines,
    coverGuests: bill.coverCharge?.guestCount ?? 0,
    deliveryBroker,
  });

  let tableFreed = false;
  let romanSplitComplete = false;
  let analyticSplitComplete = false;
  let paidShares: number | undefined;
  let totalShares: number | undefined;

  if (isRoman && roman) {
    const updated = recordRomanSharePaid(params.tableId);
    paidShares = updated?.paidShares;
    totalShares = updated?.shares;
    if (updated && updated.paidShares >= updated.shares) {
      clearTableOrders(params.tableId);
      setTableFree(params.tableId);
      tableFreed = true;
      romanSplitComplete = true;
    }
  } else if (isAnalytic && analytic && params.checkId) {
    // Le righe del conto diventano "pagate": il totale scende e il tavolo resta operativo.
    markAnalyticCheckPaid(
      params.tableId,
      params.checkId,
      paidBillLines.map((l) => l.id),
    );
    const after = consolidateBillForTable(params.edgeDb, params.tableId);
    const remaining = after.lines.filter((l) => l.id !== DISCOUNT_LINE_ID);
    if (remaining.length === 0) {
      // Tutte le righe incassate: nessuno è rimasto al tavolo.
      clearTableOrders(params.tableId);
      setTableFree(params.tableId);
      tableFreed = true;
      analyticSplitComplete = true;
    } else {
      setTableOperational(params.tableId);
      broadcast({
        type: "TABLE_STATUS_UPDATE",
        payload: { tableId: params.tableId, status: "OCCUPIED" },
        timestamp: new Date().toISOString(),
        messageId: randomUUID(),
      });
    }
  } else {
    if (roman) clearRomanSplit(params.tableId);
    clearTableOrders(params.tableId);
    setTableFree(params.tableId);
    tableFreed = true;
  }

  if (params.paymentRequestId) {
    completePaymentRequest(params.paymentRequestId);
  }

  // Incasso completato: l'eventuale esito da verificare è risolto.
  clearPendingReceipt(params.tableId);

  if (tableFreed) {
    if (getCounterOrder(params.tableId)) {
      markCounterOrderPaid(params.tableId);
    }
    broadcast({
      type: "TABLE_STATUS_UPDATE",
      payload: { tableId: params.tableId, status: "FREE" },
      timestamp: new Date().toISOString(),
      messageId: randomUUID(),
    });
  }

  broadcast({
    type: "PAYMENT_COMPLETE",
    payload: {
      requestId: params.paymentRequestId,
      tableId: params.tableId,
      receiptId: receiptResult.receipt.id,
      change: receiptResult.receipt.change,
      romanSplitComplete,
      paidShares,
      totalShares,
    },
    timestamp: new Date().toISOString(),
    messageId: randomUUID(),
  } satisfies WsEnvelope);

  let invoiceInfo: ExecutePaymentResult["invoice"];
  if (docType === "INVOICE" && params.invoiceCustomer) {
    const issued = await issueElectronicInvoice({
      edgeDb: params.edgeDb,
      locationId: params.locationId,
      receiptId: receiptResult.receipt.id,
      tableId: params.tableId,
      tableLabel: params.tableLabel,
      customer: params.invoiceCustomer,
      lines: receiptLines,
      paymentMethod,
      operatorId: params.operatorId,
      operatorName: params.operatorName,
    });
    invoiceInfo = {
      id: issued.invoice.id,
      invoiceNumber: issued.invoice.invoiceNumber,
      jsonPath: issued.jsonPath,
      xmlPath: issued.xmlPath,
      syncQueued: true,
    };
  }

  persistFiscalDocument(params.edgeDb, {
    receipt: receiptResult.receipt,
    meta: {
      tableLabel: params.tableLabel,
      tableCaption: params.isVirtual ? "Ordine" : undefined,
      guests: params.isVirtual ? undefined : params.guests,
      operatorName: params.operatorName,
      amountReceived: cashSplit?.amountReceived,
      paymentSplits: paymentSplits.length > 1 ? paymentSplits : undefined,
      serviceTypeLabel: serviceTypeLabel(serviceType),
      orderLines: receiptLines.map((l) => ({
        name: l.name,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        vatRate: l.vatRate,
      })),
      invoiceCustomer: params.invoiceCustomer,
    },
    operatorStaffId: params.operatorId,
    operatorName: params.operatorName,
    cashSessionId: cashSession.id,
    closureDate,
    serviceType,
    fileJsonPath: receiptPath,
    fileTxtPath: receiptTxtPath,
    tableLabel: params.tableLabel,
    customerBusinessName: params.invoiceCustomer?.businessName,
    invoiceId: invoiceInfo?.id,
    invoiceNumber: invoiceInfo?.invoiceNumber,
  });

  return {
    ok: true,
    receipt: receiptResult.receipt,
    receiptPath,
    change: receiptResult.receipt.change,
    tableFreed,
    romanSplitComplete,
    analyticSplitComplete,
    paidShares,
    totalShares,
    paidCheckId: params.checkId,
    invoice: invoiceInfo,
  };
}
