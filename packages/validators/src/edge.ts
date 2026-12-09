import { z } from "zod";
import { paymentSplitSchema } from "./meal-voucher-presets.js";
import { pinSchema } from "./auth.js";
import { invoiceCustomerSchema } from "./invoice.js";

export const provisionEdgeSchema = z.object({
  apiToken: z.string().min(32),
});

export const createRoomSchema = z.object({
  name: z.string().min(1).max(80),
  sortOrder: z.number().int().min(0).optional(),
  applyCoverCharge: z.boolean().optional(),
});

export const createTableSchema = z.object({
  roomId: z.string().min(1).optional(),
  label: z.string().trim().min(1).max(20),
  x: z.number().min(0),
  y: z.number().min(0),
  width: z.number().positive().optional(),
  height: z.number().positive().optional(),
  defaultGuests: z.number().int().min(1).max(30).optional(),
  isVirtual: z.boolean().optional(),
  virtualType: z.enum(["ASPORTO", "DELIVERY"]).optional(),
});

export const updateTableSchema = createTableSchema.partial();

/** Nuovo ordine dei tavoli di una sala (trascinamento dal palmare): id dal primo all'ultimo. */
export const reorderTablesSchema = z.object({
  roomId: z.string().min(1).nullable(),
  tableIds: z.array(z.string().min(1)).min(1).max(500),
});

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const HOSTNAME = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

/** IP v4 (es. 192.168.1.200) o nome host della stampante di rete. */
export const printerHostSchema = z
  .string()
  .trim()
  .refine((v) => IPV4.test(v) || (HOSTNAME.test(v) && !/^[\d.]+$/.test(v)), {
    message: "Indirizzo non valido: usa un IP (es. 192.168.1.200) o un nome host",
  });

export const createPrinterSchema = z.object({
  name: z.string().min(1),
  workCenter: z.enum(["CUCINA", "PIZZERIA", "BAR", "CHEF"]),
  host: printerHostSchema.optional(),
  port: z.number().int().min(1).max(65535).optional(),
  enabled: z.boolean().optional(),
  /** Stampante di riserva (stesso Edge); null per toglierla. */
  fallbackPrinterId: z.string().min(1).nullable().optional(),
});

export const updatePrinterSchema = createPrinterSchema.partial();

export const reprintJobSchema = z.object({
  /** Stampante su cui ristampare; se assente quella originale. */
  printerId: z.string().min(1).optional(),
});

export const categoryRoutingSchema = z.object({
  categoryId: z.string().uuid(),
  workCenter: z.enum(["CUCINA", "PIZZERIA", "BAR", "CHEF"]),
});

export const createStaffSchema = z.object({
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  email: z.string().email(),
  role: z.enum(["USER_ADMIN", "CASHIER", "WAITER"]),
  pin: pinSchema,
});

export const updateStaffSchema = z.object({
  firstName: z.string().min(1).optional(),
  lastName: z.string().min(1).optional(),
  email: z.string().email().optional(),
  role: z.enum(["USER_ADMIN", "CASHIER", "WAITER"]).optional(),
  pin: pinSchema.optional(),
  isActive: z.boolean().optional(),
});

/** Payload inviato dall'edge al cloud per allineare l'anagrafica staff (POST /api/v2/sync/staff). */
export const staffSyncSchema = z.object({
  id: z.string().uuid(),
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  email: z.string().email(),
  role: z.enum(["USER_ADMIN", "CASHIER", "WAITER"]),
  pinHash: z.string().min(10),
  isActive: z.boolean().default(true),
});

export const startShiftSchema = z.object({
  staffId: z.string().uuid(),
});

export const orderLineVariantSchema = z.object({
  variantId: z.string().uuid(),
  name: z.string().min(1),
  type: z.enum(["ADD", "REMOVE"]),
  priceDelta: z.number().min(0),
});

export const orderLineSchema = z.object({
  id: z.string().uuid().optional(),
  productId: z.string().uuid(),
  name: z.string().min(1),
  quantity: z.number().int().positive(),
  unitPrice: z.number().positive(),
  basePrice: z.number().positive().optional(),
  manualPrice: z.boolean().optional(),
  channel: z.enum(["TABLE", "TAKEAWAY", "DELIVERY"]).default("TABLE"),
  notes: z.string().optional(),
  variants: z.array(orderLineVariantSchema).default([]),
  course: z.number().int().min(1).max(4).default(1),
  hold: z.boolean().default(false),
  dessertDefer: z.boolean().default(false),
  discountPercent: z.number().min(0).max(100).optional(),
  discountToken: z.string().optional(),
  /** Tavolo fisico di destinazione in un gruppo unito (conto sull'host). */
  forTableId: z.string().min(1).optional(),
  forTableLabel: z.string().min(1).optional(),
});

export const upsertOrderSchema = z.object({
  tableId: z.string().min(1),
  operatorId: z.string().min(1),
  operatorName: z.string().min(1),
  channel: z.enum(["TABLE", "TAKEAWAY", "DELIVERY"]).default("TABLE"),
  lines: z.array(orderLineSchema).min(1),
});

export const stornoLineSchema = z.object({
  lineId: z.string().uuid(),
  operatorId: z.string().min(1),
  operatorName: z.string().min(1),
  quantity: z.number().int().positive().optional(),
});

/** Storno di più righe già inviate in un colpo solo (quantità: tutto il residuo di ogni riga). */
export const stornoBatchSchema = z.object({
  lines: z
    .array(z.object({ orderId: z.string().min(1), lineId: z.string().uuid() }))
    .min(1)
    .max(100),
  operatorId: z.string().min(1),
  operatorName: z.string().min(1),
});

export const setLinePriceSchema = z.object({
  tableId: z.string().min(1),
  lineId: z.string().uuid(),
  unitPrice: z.number().positive(),
  basePrice: z.number().positive().optional(),
  variants: z
    .array(
      z.object({
        variantId: z.string().min(1),
        name: z.string().min(1),
        type: z.enum(["ADD", "REMOVE"]),
        priceDelta: z.number(),
      }),
    )
    .optional(),
  operatorId: z.string().min(1),
  operatorName: z.string().min(1),
});

export const authorizeDiscountSchema = z.object({
  managerPin: z.string().regex(/^[0-9]{4}$/),
  // Decimali ammessi (es. 0,75%)
  discountPercent: z.number().min(0.01).max(100),
});

export const callCourseSchema = z.object({
  tableId: z.string().min(1),
  course: z.number().int().min(1).max(4),
});

export const releaseDessertSchema = z.object({
  tableId: z.string().min(1),
});

export const payTableSchema = z
  .object({
    paymentMethod: z.enum(["CASH", "POS", "MEAL_VOUCHER", "SATISPAY", "OTHER"]).optional(),
    paymentSplits: z.array(paymentSplitSchema).min(1).max(4).optional(),
    amountReceived: z.number().positive().optional(),
    operatorId: z.string().min(1),
    operatorName: z.string().min(1),
    paymentRequestId: z.string().uuid().optional(),
    splitMode: z.enum(["FULL", "ROMAN", "ANALYTIC"]).default("FULL"),
    checkId: z.string().uuid().optional(),
    documentType: z.enum(["RECEIPT", "INVOICE", "TRAINING"]).default("RECEIPT"),
    invoiceCustomer: invoiceCustomerSchema.optional(),
    fullMealReceipt: z.boolean().optional().default(false),
    /** Completa un incasso il cui scontrino è già uscito sull'RT (confermato da un responsabile). */
    resumePendingId: z.string().uuid().optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.paymentMethod && !data.paymentSplits?.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Metodo di pagamento o paymentSplits richiesti",
        path: ["paymentMethod"],
      });
    }
    if (data.documentType === "INVOICE" && !data.invoiceCustomer) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Dati cliente obbligatori per fattura",
        path: ["invoiceCustomer"],
      });
    }
    if (data.documentType !== "INVOICE" && data.invoiceCustomer) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Dati cliente consentiti solo con documento Fattura",
        path: ["invoiceCustomer"],
      });
    }
    if (data.paymentSplits?.length && data.documentType === "INVOICE") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Pagamento misto non disponibile con fattura",
        path: ["paymentSplits"],
      });
    }
  });

export const romanSplitSchema = z.object({
  shares: z.number().int().min(2).max(20),
});

export const analyticSplitSchema = z.object({
  checkCount: z.number().int().min(2).max(10).optional(),
  checks: z
    .array(
      z.object({
        id: z.string().uuid(),
        label: z.string().min(1).max(40),
        // Non solo UUID: in split analitico ci sono righe coperto ("__cover_charge__#1") e singole
        // unità ("<uuid>#u1"). La route verifica comunque che ogni id esista nel conto.
        lineIds: z.array(z.string().min(1).max(100)),
      }),
    )
    .min(2)
    .optional(),
});

export const closureReconcileSchema = z.object({
  cashDeclared: z.number().min(0),
  posDeclared: z.number().min(0).default(0),
});

/** Chiusura giornata: contanti e POS arrivano dalle sessioni di cassa del giorno. */
export const closureCompleteSchema = z.object({
  operatorId: z.string().min(1),
  operatorName: z.string().min(1),
});

export const applyPosDiscountSchema = z.object({
  lineId: z.string().uuid(),
  discountPercent: z.number().min(0.01).max(100),
  managerPin: z.string().regex(/^[0-9]{4}$/).optional(),
});

export const counterSaleSchema = z.object({
  channel: z.enum(["TAKEAWAY", "DELIVERY"]),
  operatorId: z.string().min(1),
  operatorName: z.string().min(1),
  lines: z.array(orderLineSchema).min(1),
});

export const createCounterOrderSchema = z
  .object({
    channel: z.enum(["TAKEAWAY", "DELIVERY"]),
    operatorId: z.string().min(1),
    operatorName: z.string().min(1),
    customerName: z.string().max(120).optional(),
    phone: z.string().max(30).optional(),
    address: z.string().max(200).optional(),
    notes: z.string().max(500).optional(),
    broker: z.string().max(80).optional(),
    platformOrderNumber: z.string().max(40).optional(),
    asap: z.boolean().default(true),
    scheduledAt: z.string().datetime().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.channel === "DELIVERY" && !data.asap && !data.scheduledAt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Orario consegna obbligatorio",
        path: ["scheduledAt"],
      });
    }
    if (!data.asap && !data.scheduledAt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Seleziona un orario o «Il prima possibile»",
        path: ["scheduledAt"],
      });
    }
  });

export const updateTableGuestsSchema = z
  .object({
    guests: z.number().int().positive().optional(),
    /** Coperti per tavolo fisico nel gruppo unito (host + annessi). */
    guestsByTable: z.record(z.string().min(1), z.number().int().positive()).optional(),
    operatorId: z.string().min(1),
  })
  .refine((d) => d.guests != null || (d.guestsByTable != null && Object.keys(d.guestsByTable).length > 0), {
    message: "guests o guestsByTable richiesti",
  });

export const transferTableSchema = z.object({
  sourceTableId: z.string().min(1),
  targetTableId: z.string().min(1),
  lineIds: z.array(z.string().uuid()).optional(),
  operatorId: z.string().min(1),
  operatorName: z.string().min(1),
  overridePin: z.string().regex(/^[0-9]{4}$/).optional(),
});

export const mergeTablesSchema = z.object({
  sourceTableIds: z.array(z.string().min(1)).min(1),
  targetTableId: z.string().min(1),
  operatorId: z.string().min(1),
  operatorName: z.string().min(1),
  overridePin: z.string().regex(/^[0-9]{4}$/).optional(),
  /** Coperti distinti per ogni tavolo del gruppo (conto unico, coperti separati). */
  guestsByTable: z.record(z.string().min(1), z.number().int().positive()).optional(),
});

const brokerClosureLineSchema = z.object({
  broker: z.string().min(1),
  cashAmount: z.number().min(0),
  cardAmount: z.number().min(0),
});

const internalClosureExpenseSchema = z.object({
  description: z.string().min(1),
  amount: z.number().min(0),
});

const internalClosureExtraLineSchema = z.object({
  label: z.string().min(1),
  amount: z.number(),
});

export const internalClosureCompleteSchema = z.object({
  closureDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  closureTotal: z.number().min(0),
  cashWithdrawal: z.number().min(0),
  posTotal: z.number().min(0),
  brokers: z.array(brokerClosureLineSchema).default([]),
  expenses: z.array(internalClosureExpenseSchema).default([]),
  cashFund: z.number().min(0),
  extraLines: z.array(internalClosureExtraLineSchema).default([]),
  notes: z.string().optional(),
  operatorId: z.string().min(1),
  operatorName: z.string().min(1),
});

export const updateOrderLinePriceSchema = z.object({
  tableId: z.string().min(1),
  lineId: z.string().uuid(),
  unitPrice: z.number().positive(),
  operatorId: z.string().min(1),
  operatorName: z.string().min(1),
});

export const supportReportSchema = z.object({
  message: z.string().min(1).max(4000),
  appName: z.string().max(60).optional(),
  operatorName: z.string().max(120).optional(),
});
