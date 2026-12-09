import type { MockReceipt } from "@pizzaguys/fiscal";
import type { FiscalDocumentType, PaymentMethod } from "@pizzaguys/types";

export interface PrintResult {
  success: boolean;
  printerId: string;
  filePath?: string;
  error?: string;
  /** Stato letto dalla stampante prima di stampare (solo stampanti di rete). */
  condition?: import("./printer-status.js").PrinterCondition;
}

export interface ReceiptLineInput {
  name: string;
  quantity: number;
  unitPrice: number;
  vatRate: number;
}

export interface FiscalOrderInput {
  locationId: string;
  tableId?: string;
  paymentMethod: PaymentMethod;
  documentType?: FiscalDocumentType;
  lines: ReceiptLineInput[];
  amountReceived?: number;
  paymentSplits?: import("@pizzaguys/types").PaymentSplit[];
}

export interface ReceiptResult {
  success: boolean;
  receipt?: MockReceipt;
  error?: string;
  /**
   * Esito incerto (es. l'RT non ha risposto in tempo): lo scontrino potrebbe essere uscito.
   * Non si deve riprovare né dare per fallito l'incasso prima di aver controllato sull'RT.
   */
  uncertain?: boolean;
  /** Identificativo del documento inviato all'RT (id univoco del file), utile per controllarlo. */
  pendingRef?: string;
}

export interface VoidReceiptResult {
  success: boolean;
  /** Numero/identificativo del documento di annullo emesso dall'RT. */
  voidDocumentId?: string;
  /** L'annullo automatico non è disponibile su questo dispositivo: va fatto a mano sull'RT. */
  unsupported?: boolean;
  error?: string;
}

export interface ZReportResult {
  success: boolean;
  zNumber?: number;
  /**
   * La chiusura Z non si può inviare da qui (es. RT reale con comando non ancora confermato):
   * va eseguita dal pannello dell'RT e il suo numero si registra a mano in cassa.
   */
  unsupported?: boolean;
  error?: string;
}

/** Destinazione di rete di una stampante ESC/POS (TCP raw, porta 9100 standard) */
export interface PrintTarget {
  host: string;
  port: number;
}

export interface HardwareBridge {
  /** Dispositivo fiscale in uso: "axonfpid" = RT reale tramite axonFPiD. Assente = simulato. */
  readonly fiscalDevice?: "mock" | "axonfpid";
  printEscPos(
    printerId: string,
    payload: Buffer,
    label?: string,
    target?: PrintTarget,
  ): Promise<PrintResult>;
  /** Stato della stampante (carta, coperchio, errore). Il mock risponde sempre OK. */
  getPrinterStatus(target?: PrintTarget): Promise<import("./printer-status.js").PrinterStatus>;
  emitReceipt(order: FiscalOrderInput): Promise<ReceiptResult>;
  /** Annulla un documento già emesso (id del documento come restituito da emitReceipt). */
  voidReceipt(receiptId: string, reason?: string): Promise<VoidReceiptResult>;
  emitZReport(): Promise<ZReportResult>;
  openCashDrawer(): Promise<void>;
}

export interface HardwareBridgeConfig {
  printDir: string;
  /** Legge lo stato (DLE EOT) prima di ogni stampa. Default: true. */
  statusCheck?: boolean;
  /** Attesa massima della risposta di stato. Default: 800 ms. */
  statusTimeoutMs?: number;
}
