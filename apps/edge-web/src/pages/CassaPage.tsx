import type { CashService, CashSessionStatusPayload, FiscalDocumentType, InvoiceCustomer, LocationDiscountPreset, LocationMealVoucherPreset, PaymentMethod, PrintFailedPayload, PrinterHealth, PrinterStatusPayload, PrintNoticePayload, TableStatus } from "@pizzaguys/types";
import { isCashOperatorRole, randomId } from "@pizzaguys/types";
import {
  Button,
  describeEdgeError,
  EdgeRequestError,
  getDeviceToken,
  getStableDeviceId,
  onDeviceUnpaired,
  pairDevice,
  useTheme,
} from "@pizzaguys/ui";
import { ComandaWorkspace, useComanda, type LiveTable as ComandaTable } from "@pizzaguys/comanda";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnalyticSplitPanel } from "../components/AnalyticSplitPanel";
import { OffCanvas, offCanvasFooterClass } from "../components/OffCanvas";
import { CassaHeader } from "../components/CassaHeader";
import { TableMapViewport } from "../components/TableMapViewport";
import { ConfirmModal } from "../components/ConfirmModal";
import { PendingReceiptModal, type PendingReceiptInfo } from "../components/PendingReceiptModal";
import { CounterOrderModal, type CounterChannel } from "../components/CounterOrderModal";
import { DiscountModal } from "../components/DiscountModal";
import { DiscountPresetsBar } from "../components/DiscountPresetsBar";
import { DeliveryOrdersTable } from "../components/DeliveryOrdersTable";
import { useCloudStatus } from "../lib/use-cloud-status";
import { CloudReconnectModal } from "../components/CloudReconnectModal";
import { TableDiscountModal, type TableDiscountRequest } from "../components/TableDiscountModal";
import { PaymentScreen, type PaymentChoice } from "../components/PaymentScreen";
import { EMPTY_INVOICE_CUSTOMER } from "../components/InvoiceCustomerForm";
import { parsePaymentAmount } from "../components/PaymentPad";
import { PinModal } from "../components/PinModal";
import { PinPad } from "../components/PinPad";
import { ClosureWizard } from "../components/ClosureWizard";
import { ClosureHistoryModal } from "../components/ClosureHistoryModal";
import { GuestsModal, type GuestsConfirmPayload } from "../components/GuestsModal";
import { InternalClosureWizard } from "../components/InternalClosureWizard";
import { DocumentListModal } from "../components/DocumentListModal";
import { PrintQueuePanel } from "../components/PrintQueuePanel";
import { NetworkStatusPanel, useNetworkStatus } from "../components/NetworkStatusPanel";
import { OpenTablesModal } from "../components/OpenTablesModal";
import { ReservationsModal } from "../components/ReservationsModal";
import { CashCloseWizard } from "../components/CashCloseWizard";
import { CashMovementModal } from "../components/CashMovementModal";
import { CashOpenModal } from "../components/CashOpenModal";
import { OperatorShiftsPanel } from "../components/OperatorShiftsPanel";
import { TableTransferModal } from "../components/TableTransferModal";
import { EDGE_API, edgeApi, setOperatorToken } from "../lib/api";
import { dedupeRecentCustomers } from "../lib/counter-customers";
import {
  TABLE_STATUS_COLORS,
  TABLE_STATUS_LABELS,
  filterTablesByRoom,
  formatTableLabel,
  formatUnionGuests,
  tableLabelFontClass,
} from "../lib/table-display";
import { useEdgeWs } from "../lib/ws";

const STATUS_COLORS = TABLE_STATUS_COLORS;

type ChannelFilter = "SALA" | "ASPORTO" | "DELIVERY";
type CassaWorkspace = "main" | "openTables" | "reservations" | "payment";
type UnifiedMenuItem = {
  id: string;
  label: string;
  channel: ChannelFilter;
  roomId?: string;
};

interface LiveTable {
  id: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  status: TableStatus;
  lockedBy?: string;
  lockedByName?: string;
  guests?: number;
  defaultGuests?: number;
  tableCapacity?: number;
  linkedTableIds?: string[];
  mergedIntoTableId?: string;
  openedAt?: string | null;
  isVirtual: boolean;
  virtualType: string | null;
  roomId?: string | null;
}

function formatOpenedElapsed(openedAt: string | null | undefined, nowMs: number): string {
  if (!openedAt) return "";
  const ms = nowMs - new Date(openedAt).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "0m";
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

type CashStatus = CashSessionStatusPayload & { suggestedService: CashService };

interface ShiftReminderWindow {
  day: number;
  start: string;
  end: string;
}

/** "HH:MM" → minuti da mezzanotte. "00:00" come orario di chiusura è trattato come fine giornata (24:00). */
function toMinutesOfDay(time: string, isClosingTime: boolean): number {
  const parts = time.split(":");
  const h = Number(parts[0] ?? 0);
  const m = Number(parts[1] ?? 0);
  if (isClosingTime && h === 0 && m === 0) return 24 * 60;
  return h * 60 + m;
}

/** Restituisce la fascia di oggi in cui cade `now`, se esiste. */
function findActiveShiftWindow(
  now: Date,
  schedule: ShiftReminderWindow[],
): ShiftReminderWindow | null {
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const today = now.getDay();
  return (
    schedule.find((w) => {
      if (w.day !== today) return false;
      const startMinutes = toMinutesOfDay(w.start, false);
      const endMinutes = toMinutesOfDay(w.end, true);
      return nowMinutes >= startMinutes && nowMinutes < endMinutes;
    }) ?? null
  );
}

interface Operator {
  id: string;
  firstName: string;
  lastName: string;
  role: string;
  token?: string;
}

interface BillLine {
  id: string;
  name: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  discountPercent?: number;
}

interface RomanSplitInfo {
  shares: number;
  shareAmounts: number[];
  paidShares: number;
  remainingShares: number;
  nextShareAmount: number | null;
}

interface AnalyticSplitInfo {
  checks: Array<{ id: string; label: string; lineIds: string[]; total: number; paid: boolean }>;
  unassignedLineIds: string[];
  allAssigned: boolean;
  allPaid: boolean;
}

interface TableBill {
  tableId: string;
  tableLabel: string;
  lines: BillLine[];
  total: number;
  isVirtual: boolean;
  virtualType: string | null;
  romanSplit?: RomanSplitInfo;
  analyticSplit?: AnalyticSplitInfo;
  discountAmount?: number;
  coverWaived?: boolean;
  counterOrder?: {
    displayNumber: string;
    customerName?: string;
    phone?: string;
    address?: string;
    notes?: string;
    broker?: string;
    asap: boolean;
    scheduledLabel?: string;
  };
}

interface CounterOrderRow {
  id: string;
  displayNumber: string;
  /** "GLOVO n° 1234" (F15) */
  label?: string;
  broker?: string;
  platformOrderNumber?: string;
  openedElapsed?: string;
  kitchenElapsed?: string;
  kitchenMinutes?: number | null;
  channel: CounterChannel;
  customerName?: string;
  phone?: string;
  address?: string;
  scheduledLabel: string;
  status: TableStatus;
  total: number;
  lineCount: number;
}

interface PaymentRequest {
  requestId: string;
  tableId: string;
  tableLabel: string;
  total: number;
  operatorName: string;
}

const RESTORE_DISMISSED_KEY = "pg-cassa-restore-dismissed";

interface RuntimeRestoreInfo {
  restoredAt: string;
  openTables: number;
  openOrders: number;
  openCounterOrders: number;
  releasedLocks: number;
  errors: string[];
}

export function CassaPage({
  locationName,
  onAdmin,
}: {
  locationName?: string;
  onAdmin: () => void;
}) {
  const { theme, setTheme } = useTheme();
  const { connected, on, send, reconnects, info: wsInfo } = useEdgeWs();
  const { cloud, syncQueue, devicePairing, refresh: refreshCloud } = useCloudStatus(connected);
  const network = useNetworkStatus(connected);
  const [showCloudReconnect, setShowCloudReconnect] = useState(false);
  const [operator, setOperator] = useState<Operator | null>(null);
  const [pin, setPin] = useState("");
  const [pinError, setPinError] = useState("");
  const [tables, setTables] = useState<LiveTable[]>([]);
  const [channelFilter, setChannelFilter] = useState<ChannelFilter>("SALA");
  const [selectedTable, setSelectedTable] = useState<LiveTable | null>(null);
  const [bill, setBill] = useState<TableBill | null>(null);
  const [message, setMessage] = useState("");
  const [paymentError, setPaymentError] = useState("");
  const [loading, setLoading] = useState(false);
  const [lockPending, setLockPending] = useState<string | null>(null);
  const [pendingUnlockTable, setPendingUnlockTable] = useState<LiveTable | null>(null);
  const [pinModalError, setPinModalError] = useState("");
  const [paymentMethod, setPaymentMethod] = useState<PaymentChoice>("CASH");
  const [documentType, setDocumentType] = useState<FiscalDocumentType>("RECEIPT");
  const [invoiceCustomer, setInvoiceCustomer] = useState<InvoiceCustomer>(EMPTY_INVOICE_CUSTOMER);
  const [fullMealReceipt, setFullMealReceipt] = useState(false);
  const [cashAmount, setCashAmount] = useState("");
  const [paymentRequestId, setPaymentRequestId] = useState<string | undefined>();
  const [paymentResult, setPaymentResult] = useState<{
    change?: number;
    receiptId?: string;
    romanSplitComplete?: boolean;
    paidShares?: number;
    totalShares?: number;
    documentType?: FiscalDocumentType;
    invoiceNumber?: string;
    invoiceId?: string;
  } | null>(null);
  const [pendingPayments, setPendingPayments] = useState<PaymentRequest[]>([]);
  /** Stampe non riuscite (da qualunque dispositivo), finché la cassa non le chiude. */
  const [printAlerts, setPrintAlerts] = useState<
    { id: string; at: string; messages: string[]; level: "error" | "warning" | "info" }[]
  >([]);
  /** R3: stato delle stampanti (carta, coperchio, raggiungibilità) e coda di stampa */
  const [printerHealth, setPrinterHealth] = useState<PrinterHealth[]>([]);
  const [showPrintQueue, setShowPrintQueue] = useState(false);
  const [showNetwork, setShowNetwork] = useState(false);
  const printersDown = printerHealth.filter(
    (p) => ["PAPER_OUT", "COVER_OPEN", "ERROR", "UNREACHABLE"].includes(p.condition) || p.pendingJobs > 0,
  );
  /** Ripristino dello stato dopo un riavvio dell'Edge (T19). */
  const [runtimeRestore, setRuntimeRestore] = useState<RuntimeRestoreInfo | null>(null);
  const [dismissedRestoreAt, setDismissedRestoreAt] = useState<string | null>(() => {
    try {
      return localStorage.getItem(RESTORE_DISMISSED_KEY);
    } catch {
      return null;
    }
  });
  const [romanShares, setRomanShares] = useState("2");
  const [discountLine, setDiscountLine] = useState<BillLine | null>(null);
  const [discountError, setDiscountError] = useState("");
  const [maxDiscount, setMaxDiscount] = useState(20);
  const [pinDiscountThreshold, setPinDiscountThreshold] = useState(10);
  const [discountPresets, setDiscountPresets] = useState<LocationDiscountPreset[]>([]);
  const [mealVoucherPresets, setMealVoucherPresets] = useState<LocationMealVoucherPreset[]>([]);
  const [mealVoucherAmount, setMealVoucherAmount] = useState("");
  const [remainderMethod, setRemainderMethod] = useState<"CASH" | "POS">("CASH");
  const [remainderCashAmount, setRemainderCashAmount] = useState("");
  const [pendingPreset, setPendingPreset] = useState<LocationDiscountPreset | null>(null);
  const [presetPinError, setPresetPinError] = useState("");
  const [showTableDiscount, setShowTableDiscount] = useState(false);
  const [tableDiscountError, setTableDiscountError] = useState("");
  const [panelTab, setPanelTab] = useState<"conto" | "comanda">("conto");
  const [pendingUnlockAction, setPendingUnlockAction] = useState<"view" | "comanda" | null>(null);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [confirmPrebill, setConfirmPrebill] = useState(false);
  const [confirmRomanSplit, setConfirmRomanSplit] = useState(false);
  const [confirmClosure, setConfirmClosure] = useState(false);
  const [confirmClosePanel, setConfirmClosePanel] = useState(false);
  const [confirmCancelSplit, setConfirmCancelSplit] = useState(false);
  /** Chiudi tavolo senza incasso (F4): conferma → PIN responsabile */
  const [closeTableStep, setCloseTableStep] = useState<"confirm" | "pin" | null>(null);
  const [closeTableError, setCloseTableError] = useState("");
  const [showProfileModal, setShowProfileModal] = useState(false);
  const [profilePin, setProfilePin] = useState("");
  const [profilePinConfirm, setProfilePinConfirm] = useState("");
  const [profilePinError, setProfilePinError] = useState("");
  const [profileSaving, setProfileSaving] = useState(false);
  const [showTransferModal, setShowTransferModal] = useState(false);
  const [contoMoreOpen, setContoMoreOpen] = useState(false);
  const [payPrepareOpen, setPayPrepareOpen] = useState(false);
  const [rooms, setRooms] = useState<Array<{ id: string; name: string }>>([]);
  const [selectedRoomId, setSelectedRoomId] = useState("");
  const [shiftReminderSchedule, setShiftReminderSchedule] = useState<ShiftReminderWindow[]>([]);
  const [activeShiftReminderWindow, setActiveShiftReminderWindow] =
    useState<ShiftReminderWindow | null>(null);
  /** Stato della cassa: il locale è operativo solo con una sessione aperta. null = non ancora noto. */
  const [cashStatus, setCashStatus] = useState<CashStatus | null>(null);
  const cashClosed = cashStatus?.open === false;
  const canOperateCash = isCashOperatorRole(operator?.role);
  const [showCashOpen, setShowCashOpen] = useState(false);
  const [showCashClose, setShowCashClose] = useState(false);
  const [showCashMovements, setShowCashMovements] = useState(false);
  const [showOperatorShifts, setShowOperatorShifts] = useState(false);
  const [showClosureWizard, setShowClosureWizard] = useState(false);
  const [showInternalClosureWizard, setShowInternalClosureWizard] = useState(false);
  const [showClosureHistory, setShowClosureHistory] = useState(false);
  const [showDocumentList, setShowDocumentList] = useState(false);
  const [workspace, setWorkspace] = useState<CassaWorkspace>("main");
  const [analyticCheckId, setAnalyticCheckId] = useState<string | undefined>();
  const [counterOrders, setCounterOrders] = useState<CounterOrderRow[]>([]);
  const [showCounterModal, setShowCounterModal] = useState(false);
  const [counterModalChannel, setCounterModalChannel] = useState<CounterChannel>("TAKEAWAY");
  const [pendingGuestsTable, setPendingGuestsTable] = useState<LiveTable | null>(null);
  const [showEditGuestsModal, setShowEditGuestsModal] = useState(false);
  const [guestsModalLoading, setGuestsModalLoading] = useState(false);
  const [guestsModalError, setGuestsModalError] = useState("");
  const [venueCapacityWarning, setVenueCapacityWarning] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const payInFlightRef = useRef(false);
  const resumePendingRef = useRef<string | undefined>(undefined);
  const [pendingVerify, setPendingVerify] = useState<PendingReceiptInfo | null>(null);
  const [pendingVerifyError, setPendingVerifyError] = useState("");
  const tablesRef = useRef(tables);
  const pendingUnlockTableRef = useRef(pendingUnlockTable);
  const pendingUnlockActionRef = useRef(pendingUnlockAction);
  tablesRef.current = tables;
  pendingUnlockTableRef.current = pendingUnlockTable;
  pendingUnlockActionRef.current = pendingUnlockAction;

  const canComanda = operator?.role === "USER_ADMIN" || operator?.role === "CASHIER";
  const isComandaMode =
    !!selectedTable && panelTab === "comanda" && canComanda && !!operator;

  // Comanda: stessa logica e schermata del palmare (@pizzaguys/comanda).
  const comandaTables = useMemo<ComandaTable[]>(
    () => tables.map((t) => ({ ...t, defaultGuests: t.defaultGuests ?? 0 })),
    [tables],
  );
  const comandaTable: ComandaTable | null =
    isComandaMode && selectedTable
      ? { ...selectedTable, defaultGuests: selectedTable.defaultGuests ?? 0 }
      : null;
  const comanda = useComanda({
    api: edgeApi,
    send,
    operator,
    table: comandaTable,
    tables: comandaTables,
    isOffline: !connected,
    setMessage,
    onSubmitted: () => {
      loadTables();
      if (selectedTable) void loadBill(selectedTable.id);
    },
  });
  const comandaTableId = comandaTable?.id ?? null;
  const openComanda = comanda.open;
  useEffect(() => {
    if (comandaTableId) void openComanda(comandaTableId, { resetNavigation: true });
  }, [comandaTableId, openComanda]);

  /** Uscita dalla comanda: bozza salvata, tavolo sbloccato, si torna al conto. */
  const leaveComanda = async () => {
    if (!selectedTable || !operator) return;
    try {
      await comanda.persistDraft();
    } catch {
      setMessage("Bozza non salvata — riprova");
      return;
    }
    try {
      await edgeApi(`/api/tables/${selectedTable.id}/unlock`, {
        method: "POST",
        body: JSON.stringify({ operatorId: operator.id }),
      });
    } catch {
      send("RELEASE_TABLE_LOCK", { tableId: selectedTable.id, operatorId: operator.id });
    }
    comanda.reset();
    setPanelTab("conto");
    loadTables();
    void loadBill(selectedTable.id);
  };
  const isCounterOrderSelected = Boolean(bill?.counterOrder);
  const showCounterOrders = channelFilter === "ASPORTO" || channelFilter === "DELIVERY";
  const counterChannelLabel = channelFilter === "ASPORTO" ? "asporto" : "delivery";
  const counterAsideOpen =
    showCounterOrders && Boolean(selectedTable) && !showCounterModal;
  const recentCounterCustomers = useMemo(
    () => dedupeRecentCustomers(counterOrders),
    [counterOrders],
  );

  const loadCounterOrders = useCallback(() => {
    const channel = channelFilter === "ASPORTO" ? "TAKEAWAY" : channelFilter === "DELIVERY" ? "DELIVERY" : undefined;
    const query = channel ? `?channel=${channel}` : "";
    void edgeApi<CounterOrderRow[]>(`/api/pos/counter-orders${query}`).then(setCounterOrders);
  }, [channelFilter]);

  const loadTables = useCallback(() => {
    void edgeApi<LiveTable[]>("/api/tables/live").then(setTables);
    void edgeApi<Array<{ id: string; name: string }>>("/api/rooms").then(setRooms);
    void edgeApi<{
      venueCapacityWarning?: string | null;
      shiftReminderSchedule?: ShiftReminderWindow[];
      runtimeRestore?: RuntimeRestoreInfo | null;
      cashSession?: CashStatus;
    }>("/api/status").then((s) => {
      setVenueCapacityWarning(s.venueCapacityWarning ?? null);
      setCashStatus(s.cashSession ?? null);
      setShiftReminderSchedule(s.shiftReminderSchedule ?? []);
      setRuntimeRestore(s.runtimeRestore ?? null);
    });
  }, []);

  const loadPendingPayments = useCallback(() => {
    void edgeApi<
      Array<{
        id: string;
        tableId: string;
        tableLabel: string;
        total: number;
        operatorName: string;
      }>
    >("/api/pos/payment-requests").then((rows) =>
      setPendingPayments(
        rows.map((r) => ({
          requestId: r.id,
          tableId: r.tableId,
          tableLabel: r.tableLabel,
          total: r.total,
          operatorName: r.operatorName,
        })),
      ),
    );
  }, []);

  const loadBill = useCallback(async (tableId: string) => {
    try {
      const data = await edgeApi<TableBill>(`/api/pos/tables/${tableId}/bill`);
      setBill(data);
    } catch {
      setBill(null);
    }
  }, []);

  const loadCashStatus = useCallback(() => {
    void edgeApi<CashStatus>("/api/cash-sessions/current").then(setCashStatus);
  }, []);

  /** Orario di lavoro configurato dal Cloud: a cassa chiusa il banner lo ricorda. */
  useEffect(() => {
    if (!cashClosed || shiftReminderSchedule.length === 0) {
      setActiveShiftReminderWindow(null);
      return;
    }
    const check = () =>
      setActiveShiftReminderWindow(findActiveShiftWindow(new Date(), shiftReminderSchedule));
    check();
    const interval = setInterval(check, 60_000);
    return () => clearInterval(interval);
  }, [cashClosed, shiftReminderSchedule]);

  /** Stato iniziale delle stampanti; poi arrivano gli aggiornamenti PRINTER_STATUS. */
  useEffect(() => {
    if (!operator) return;
    void edgeApi<{ printers: PrinterHealth[] }>("/api/printers/status")
      .then((r) => setPrinterHealth(r.printers))
      .catch(() => undefined);
  }, [operator]);

  useEffect(() => {
    if (!operator) return;
    loadTables();
    loadPendingPayments();
    loadCounterOrders();
    loadCashStatus();
    void edgeApi<{
      snapshot?: {
        settings?: { maxDiscountPercent?: number; pinDiscountThresholdPercent?: number };
        discountPresets?: LocationDiscountPreset[];
        mealVoucherPresets?: LocationMealVoucherPreset[];
      };
    }>("/api/menu").then((m) => {
      setMaxDiscount(m.snapshot?.settings?.maxDiscountPercent ?? 20);
      setPinDiscountThreshold(m.snapshot?.settings?.pinDiscountThresholdPercent ?? 10);
      setDiscountPresets(
        [...(m.snapshot?.discountPresets ?? [])].sort(
          (a, b) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label, "it"),
        ),
      );
      setMealVoucherPresets(
        [...(m.snapshot?.mealVoucherPresets ?? [])].sort(
          (a, b) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label, "it"),
        ),
      );
    });
  }, [operator, loadTables, loadPendingPayments, loadCounterOrders, loadCashStatus]);

  useEffect(() => {
    if (rooms.length === 0) {
      setSelectedRoomId("");
      return;
    }
    setSelectedRoomId((current) => {
      if (current && rooms.some((room) => room.id === current)) return current;
      const internalRoom = rooms.find((room) => room.name.trim().toLowerCase().includes("interna"));
      return internalRoom?.id ?? rooms[0]?.id ?? "";
    });
  }, [rooms]);

  useEffect(() => {
    if (!operator) return;
    loadCounterOrders();
  }, [channelFilter, operator, loadCounterOrders]);

  // Errori dell'Edge su un comando inviato: sempre visibili, mai persi
  useEffect(
    () =>
      on("ERROR", (payload) => {
        const m = (payload as { message?: string })?.message;
        if (m) setMessage(m);
      }),
    [on],
  );

  // Dopo una riconnessione ricarica tavoli e asporto/delivery persi mentre era scollegata
  useEffect(() => {
    if (reconnects === 0 || !operator) return;
    loadTables();
    loadCounterOrders();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reconnects]);

  useEffect(() => {
    if (!operator) return;
    loadTables();
    const offLocked = on("TABLE_LOCKED_BROADCAST", () => loadTables());
    const offStatus = on("TABLE_STATUS_UPDATE", () => {
      loadTables();
      loadCounterOrders();
    });
    const offPending = on("PAYMENT_PENDING", (payload) => {
      const p = payload as {
        requestId: string;
        tableId: string;
        tableLabel: string;
        total: number;
        operatorName: string;
      };
      setPendingPayments((prev) => {
        if (prev.some((x) => x.requestId === p.requestId)) return prev;
        return [
          ...prev,
          {
            requestId: p.requestId,
            tableId: p.tableId,
            tableLabel: p.tableLabel,
            total: p.total,
            operatorName: p.operatorName,
          },
        ];
      });
      loadTables();
    });
    const offCashStatus = on("CASH_SESSION_STATUS", (payload) => {
      // Il servizio proposto può cambiare dopo una chiusura: lo ricalcola l'Edge.
      setCashStatus((prev) => ({
        suggestedService: prev?.suggestedService ?? "LUNCH",
        ...(payload as CashSessionStatusPayload),
      }));
      loadCashStatus();
    });
    const offPrintFailed = on("PRINT_FAILED", (payload) => {
      const p = payload as PrintFailedPayload;
      setPrintAlerts((prev) => [
        ...prev,
        {
          id: randomId(),
          at: new Date().toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" }),
          messages: p.messages,
          level: "error",
        },
      ]);
    });
    const offPrintNotice = on("PRINT_NOTICE", (payload) => {
      const p = payload as PrintNoticePayload;
      setPrintAlerts((prev) => [
        ...prev,
        {
          id: randomId(),
          at: new Date().toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" }),
          messages: [p.message],
          level: p.level,
        },
      ]);
    });
    const offPrinterStatus = on("PRINTER_STATUS", (payload) => {
      setPrinterHealth((payload as PrinterStatusPayload).printers);
    });
    const offComplete = on("PAYMENT_COMPLETE", () => {
      loadPendingPayments();
      loadTables();
    });
    const offGranted = on("LOCK_GRANTED", (payload) => {
      const p = payload as { tableId: string };
      setLockPending(null);
      setPinModalError("");
      const table =
        tablesRef.current.find((t) => t.id === p.tableId) ?? pendingUnlockTableRef.current;
      if (table) {
        setSelectedTable(table);
        const action = pendingUnlockActionRef.current;
        setPanelTab(action === "comanda" ? "comanda" : "conto");
        if (action !== "comanda") void loadBill(table.id);
      }
      setPendingUnlockTable(null);
      setPendingUnlockAction(null);
    });
    const offDenied = on("LOCK_DENIED", (payload) => {
      const p = payload as { reason?: string };
      setLockPending(null);
      setPinModalError(p.reason ?? "Sblocco negato");
    });
    const offMoved = on("TABLE_ACCOUNT_MOVED", (payload) => {
      const p = payload as { sourceTableIds: string[]; targetTableId: string };
      loadTables();
      if (selectedTable && p.sourceTableIds.includes(selectedTable.id)) {
        void loadBill(selectedTable.id).then(() => {
          setBill((b) => (b && b.lines.length === 0 ? null : b));
        });
      }
      if (selectedTable?.id === p.targetTableId) {
        void loadBill(p.targetTableId);
      }
    });
    return () => {
      offLocked();
      offStatus();
      offPending();
      offPrintFailed();
      offPrintNotice();
      offPrinterStatus();
      offCashStatus();
      offComplete();
      offGranted();
      offDenied();
      offMoved();
    };
  }, [operator, on, loadTables, loadPendingPayments, loadCounterOrders, loadBill]);

  useEffect(() => {
    if (!operator) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [operator]);

  useEffect(() => {
    if (selectedTable) void loadBill(selectedTable.id);
  }, [selectedTable, loadBill]);

  const verifyPin = async (value: string) => {
    setPinError("");
    try {
      // Tablet di supporto al primo accesso: il PIN abbina anche il dispositivo (il PC cassa è già fidato)
      if (!getDeviceToken()) {
        await pairDevice(EDGE_API, { pin: value, deviceId: getStableDeviceId("cassa"), deviceKind: "cassa" });
      }
      const op = await edgeApi<Operator>("/api/staff/verify-pin", {
        method: "POST",
        body: JSON.stringify({ pin: value, startShift: true }),
      });
      setOperatorToken(op.token ?? null);
      setOperator(op);
      setPin("");
    } catch (e) {
      setPinError(e instanceof EdgeRequestError && e.code === "PIN_WRONG" ? "PIN errato" : describeEdgeError(e));
      setPin("");
    }
  };

  // Tablet scollegato dalla cassa (revoca): si torna al PIN, che lo riabbina
  useEffect(
    () =>
      onDeviceUnpaired(({ message }) => {
        setOperatorToken(null);
        setOperator(null);
        setPinError(message);
      }),
    [],
  );
  const acquireTableLock = async (
    table: LiveTable,
    overridePin?: string,
    guests?: number,
  ) => {
    if (!operator) throw new Error("Operatore non autenticato");
    return edgeApi<{
      tableId: string;
      status: string;
      lockedBy?: string;
      lockedByName?: string;
      guests?: number;
      openedAt?: string | null;
      venueCapacityWarning?: string | null;
    }>(`/api/tables/${table.id}/lock`, {
      method: "POST",
      body: JSON.stringify({
        operatorId: operator.id,
        operatorName: `${operator.firstName} ${operator.lastName}`,
        overridePin,
        guests: guests ?? table.guests ?? 1,
      }),
    });
  };

  const enterComanda = async () => {
    if (!selectedTable || !operator || !canComanda) return;
    if (selectedTable.status === "LOCKED" && selectedTable.lockedBy !== operator.id) {
      setPendingUnlockTable(selectedTable);
      setPendingUnlockAction("comanda");
      setPinModalError("");
      return;
    }
    if (selectedTable.status === "LOCKED" && selectedTable.lockedBy === operator.id) {
      setPanelTab("comanda");
      return;
    }

    setLockPending(selectedTable.id);
    setMessage("");
    try {
      const lock = await acquireTableLock(selectedTable);
      if (lock.venueCapacityWarning) setVenueCapacityWarning(lock.venueCapacityWarning);
      setSelectedTable({
        ...selectedTable,
        status: "LOCKED",
        lockedBy: lock.lockedBy ?? operator.id,
        lockedByName: lock.lockedByName ?? `${operator.firstName} ${operator.lastName}`,
        guests: lock.guests ?? selectedTable.guests,
        openedAt: lock.openedAt ?? selectedTable.openedAt,
      });
      setPanelTab("comanda");
      loadTables();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Impossibile aprire la comanda");
    } finally {
      setLockPending(null);
    }
  };

  const handleUnlockPin = async (value: string) => {
    if (!operator || !pendingUnlockTable) return;
    setPinModalError("");
    setLockPending(pendingUnlockTable.id);
    try {
      const lock = await acquireTableLock(pendingUnlockTable, value);
      if (lock.venueCapacityWarning) setVenueCapacityWarning(lock.venueCapacityWarning);
      const table = {
        ...pendingUnlockTable,
        status: "LOCKED" as const,
        lockedBy: lock.lockedBy ?? operator.id,
        lockedByName: lock.lockedByName ?? `${operator.firstName} ${operator.lastName}`,
        guests: lock.guests ?? pendingUnlockTable.guests,
        openedAt: lock.openedAt ?? pendingUnlockTable.openedAt,
      };
      const action = pendingUnlockActionRef.current;
      setSelectedTable(table);
      setPanelTab(action === "comanda" ? "comanda" : "conto");
      if (action !== "comanda") void loadBill(table.id);
      setPendingUnlockTable(null);
      setPendingUnlockAction(null);
      loadTables();
    } catch (err) {
      setPinModalError(err instanceof Error ? err.message : "Sblocco negato");
    } finally {
      setLockPending(null);
    }
  };

  const openTable = (tableId: string, requestId?: string) => {
    const table = tables.find((t) => t.id === tableId);
    if (table) {
      setSelectedTable(table);
      setPaymentRequestId(requestId);
      void loadBill(tableId);
    }
  };

  const openTableById = async (tableId: string) => {
    let table = tables.find((t) => t.id === tableId);
    if (!table) {
      const live = await edgeApi<LiveTable[]>("/api/tables/live");
      setTables(live);
      table = live.find((t) => t.id === tableId);
    }
    if (table) {
      setChannelFilter("SALA");
      selectTable(table);
    }
  };

  const selectTable = (table: LiveTable) => {
    if (!table.isVirtual && table.status === "FREE") {
      setGuestsModalError("");
      setPendingGuestsTable(table);
      return;
    }
    if (table.status === "LOCKED" && table.lockedBy === operator?.id) {
      setPaymentRequestId(undefined);
      setSelectedTable(table);
      setPanelTab("conto");
      setMessage("");
      setPaymentResult(null);
      void loadBill(table.id);
      return;
    }
    if (table.status === "LOCKED" && table.lockedBy !== operator?.id) {
      setPendingUnlockTable(table);
      setPendingUnlockAction("view");
      setPinModalError("");
      return;
    }
    setPaymentRequestId(undefined);
    setSelectedTable(table);
    setPanelTab("conto");
    setMessage("");
    setPaymentResult(null);
    void loadBill(table.id);
  };

  const openTableWithGuests = async (table: LiveTable, payload: GuestsConfirmPayload) => {
    if (!operator) return;
    setGuestsModalLoading(true);
    setGuestsModalError("");
    try {
      let target = table;
      if (payload.mergeTableIds.length > 0) {
        await edgeApi("/api/tables/merge", {
          method: "POST",
          body: JSON.stringify({
            operatorId: operator.id,
            operatorName: `${operator.firstName} ${operator.lastName}`,
            sourceTableIds: payload.mergeTableIds,
            targetTableId: table.id,
            guestsByTable: payload.guestsByTable,
          }),
        });
        const live = await edgeApi<LiveTable[]>("/api/tables/live");
        setTables(live);
        target = live.find((t) => t.id === table.id) ?? target;
      }
      const hostGuests = payload.guestsByTable[table.id] ?? payload.guests;
      const lock = await acquireTableLock(target, undefined, hostGuests);
      if (lock.venueCapacityWarning) setVenueCapacityWarning(lock.venueCapacityWarning);
      setPendingGuestsTable(null);
      setSelectedTable({
        ...target,
        status: "LOCKED",
        lockedBy: lock.lockedBy ?? operator.id,
        lockedByName: lock.lockedByName ?? `${operator.firstName} ${operator.lastName}`,
        guests: lock.guests ?? hostGuests,
        openedAt: lock.openedAt ?? target.openedAt,
      });
      setPanelTab("conto");
      setMessage(
        Object.keys(payload.guestsByTable).length > 1
          ? `Tavoli uniti · ${Object.values(payload.guestsByTable).join("+")} cop. (tot. ${payload.guests})`
          : `Tavolo aperto · ${payload.guests} coperti`,
      );
      loadTables();
      void loadBill(target.id);
    } catch (err) {
      setGuestsModalError(err instanceof Error ? err.message : "Errore apertura tavolo");
    } finally {
      setGuestsModalLoading(false);
    }
  };

  const saveTableGuests = async (payload: GuestsConfirmPayload) => {
    if (!operator || !selectedTable) return;
    setGuestsModalLoading(true);
    setGuestsModalError("");
    try {
      if (payload.mergeTableIds.length > 0) {
        await edgeApi("/api/tables/merge", {
          method: "POST",
          body: JSON.stringify({
            operatorId: operator.id,
            operatorName: `${operator.firstName} ${operator.lastName}`,
            sourceTableIds: payload.mergeTableIds,
            targetTableId: selectedTable.id,
            guestsByTable: payload.guestsByTable,
          }),
        });
      }
      const row = await edgeApi<{
        guests: number;
        guestTotal?: number;
        tableCapacity?: number;
        guestsByTable?: Record<string, number>;
      }>(`/api/tables/${selectedTable.id}/guests`, {
        method: "PATCH",
        body: JSON.stringify({
          guestsByTable: payload.guestsByTable,
          guests: payload.guestsByTable[selectedTable.id] ?? payload.guests,
          operatorId: operator.id,
        }),
      });
      setShowEditGuestsModal(false);
      const parts = Object.values(payload.guestsByTable).filter((g) => g > 0);
      const total = row.guestTotal ?? parts.reduce((a, b) => a + b, 0);
      const live = await edgeApi<LiveTable[]>("/api/tables/live");
      if (Array.isArray(live)) {
        setTables(live);
        const updated = live.find((t) => t.id === selectedTable.id);
        if (updated) setSelectedTable(updated);
      } else {
        setSelectedTable({
          ...selectedTable,
          guests: row.guestsByTable?.[selectedTable.id] ?? row.guests,
          tableCapacity: row.tableCapacity,
        });
      }
      setMessage(
        parts.length > 1
          ? `Coperti aggiornati: ${parts.join("+")} · tot. ${total}`
          : `Coperti aggiornati: ${total}`,
      );
      loadTables();
      void loadBill(selectedTable.id);
    } catch (err) {
      setGuestsModalError(err instanceof Error ? err.message : "Errore aggiornamento coperti");
    } finally {
      setGuestsModalLoading(false);
    }
  };

  const selectCounterOrder = (order: CounterOrderRow) => {
    const table: LiveTable = {
      id: order.id,
      label: order.label ?? order.displayNumber,
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      status: order.status,
      isVirtual: true,
      virtualType: order.channel === "TAKEAWAY" ? "ASPORTO" : "DELIVERY",
    };
    selectTable(table);
  };

  const openCounterModal = (channel: CounterChannel) => {
    if (cashClosed) {
      setMessage("Cassa chiusa — l'operatore cassa deve aprire il servizio per incassare, inviare comande e aprire ordini al banco");
      return;
    }
    setCounterModalChannel(channel);
    setChannelFilter(channel === "TAKEAWAY" ? "ASPORTO" : "DELIVERY");
    setSelectedTable(null);
    setBill(null);
    setPaymentResult(null);
    setShowCounterModal(true);
  };

  /** Copia di tutta la comanda per la cassa, sulla stampante Bar (F14) */
  const handleReprintComanda = async () => {
    if (!selectedTable || !operator) return;
    setLoading(true);
    try {
      const result = await edgeApi<{ ok: boolean; printWarnings: string[] }>(
        `/api/tables/${selectedTable.id}/reprint-comanda`,
        {
          method: "POST",
          body: JSON.stringify({ operatorName: `${operator.firstName} ${operator.lastName}` }),
        },
      );
      setMessage(
        result.ok
          ? `Copia comanda di ${selectedTable.label} stampata sulla stampante Bar`
          : `Copia comanda non stampata: ${result.printWarnings.join(" · ")}`,
      );
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Ristampa comanda non riuscita");
    } finally {
      setLoading(false);
    }
  };

  const handleCloseTableWithoutPayment = async (managerPin: string) => {
    if (!selectedTable || !operator) return;
    setCloseTableError("");
    try {
      const result = await edgeApi<{ voided: Array<{ itemName: string; quantity: number }>; printWarnings: string[] }>(
        `/api/tables/${selectedTable.id}/close-without-payment`,
        {
          method: "POST",
          body: JSON.stringify({
            operatorId: operator.id,
            operatorName: `${operator.firstName} ${operator.lastName}`,
            managerPin,
          }),
        },
      );
      setCloseTableStep(null);
      const pieces = result.voided.reduce((n, v) => n + v.quantity, 0);
      setMessage(
        `Tavolo ${selectedTable.label} chiuso senza incasso` +
          (pieces > 0 ? ` — ${pieces} ${pieces === 1 ? "piatto stornato" : "piatti stornati"}, annullo inviato ai reparti` : "") +
          (result.printWarnings.length > 0 ? `. ATTENZIONE: ${result.printWarnings.join(" · ")}` : ""),
      );
      setSelectedTable(null);
      setBill(null);
      loadTables();
    } catch (err) {
      setCloseTableError(err instanceof Error ? err.message : "Chiusura non riuscita");
    }
  };

  const handleChannelFilter = (id: ChannelFilter) => {
    setWorkspace("main");
    setChannelFilter(id);
    if (id === "SALA") {
      if (selectedTable?.isVirtual) {
        setSelectedTable(null);
        setBill(null);
        setPaymentResult(null);
      }
    } else if (selectedTable && !selectedTable.isVirtual) {
      setSelectedTable(null);
      setBill(null);
      setPaymentResult(null);
    }
  };

  const handleCreateCounterOrder = async (payload: {
    channel: CounterChannel;
    customerName?: string;
    phone?: string;
    address?: string;
    notes?: string;
    broker?: string;
    asap: boolean;
    scheduledAt?: string;
  }) => {
    if (!operator) return;
    setLoading(true);
    setMessage("");
    try {
      const result = await edgeApi<{
        order: {
          id: string;
          displayNumber: string;
          label?: string;
          virtualType: string;
        };
      }>("/api/pos/counter-orders", {
        method: "POST",
        body: JSON.stringify({
          ...payload,
          operatorId: operator.id,
          operatorName: `${operator.firstName} ${operator.lastName}`,
        }),
      });
      const table: LiveTable = {
        id: result.order.id,
        label: result.order.label ?? result.order.displayNumber,
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        status: "OCCUPIED",
        isVirtual: true,
        virtualType: result.order.virtualType,
      };
      setShowCounterModal(false);
      setSelectedTable(table);
      setPanelTab("comanda");
      loadCounterOrders();
      loadTables();
      setLockPending(table.id);
      try {
        const lock = await acquireTableLock(table);
        setSelectedTable({
          ...table,
          status: "LOCKED",
          lockedBy: lock.lockedBy ?? operator.id,
          lockedByName: lock.lockedByName ?? `${operator.firstName} ${operator.lastName}`,
        });
        loadTables();
      } finally {
        setLockPending(null);
      }
      setMessage(`Ordine ${result.order.label ?? result.order.displayNumber} aperto`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Errore apertura ordine");
    } finally {
      setLoading(false);
    }
  };

  const handlePrebill = async () => {
    if (!selectedTable || !bill) return;
    setLoading(true);
    setMessage("");
    try {
      await edgeApi(`/api/pos/tables/${selectedTable.id}/prebill`, { method: "POST" });
      setMessage("Preconto stampato");
      loadTables();
      void loadBill(selectedTable.id);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Errore preconto");
    } finally {
      setLoading(false);
    }
  };

  const handleCancelSplit = async () => {
    if (!selectedTable) return;
    setLoading(true);
    setMessage("");
    try {
      const result = await edgeApi<{ bill: TableBill }>(
        `/api/pos/tables/${selectedTable.id}/split/cancel`,
        { method: "POST" },
      );
      setBill(result.bill);
      setAnalyticCheckId(undefined);
      if (workspace === "payment") setWorkspace("main");
      loadTables();
      setMessage("Split annullato — puoi pagare il conto intero");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Errore annullamento split");
    } finally {
      setLoading(false);
    }
  };

  const handleStartRomanSplit = async () => {
    if (!selectedTable || !bill) return;
    const shares = Number.parseInt(romanShares, 10);
    if (shares < 2) {
      setMessage("Minimo 2 quote");
      return;
    }
    setLoading(true);
    setMessage("");
    try {
      const result = await edgeApi<{ bill: TableBill }>(
        `/api/pos/tables/${selectedTable.id}/split/roman`,
        { method: "POST", body: JSON.stringify({ shares }) },
      );
      setBill(result.bill);
      loadTables();
      setMessage(`Split romano: ${shares} quote`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Errore split");
    } finally {
      setLoading(false);
    }
  };

  /** "N conti analitici + il resto alla romana": le quote dividono quello che resta da pagare. */
  const handleStartRomanRest = async (shares: number) => {
    if (!selectedTable || !bill) return;
    setLoading(true);
    setMessage("");
    try {
      const result = await edgeApi<{ bill: TableBill }>(
        `/api/pos/tables/${selectedTable.id}/split/roman`,
        { method: "POST", body: JSON.stringify({ shares }) },
      );
      setBill(result.bill);
      setPayPrepareOpen(false);
      loadTables();
      setMessage(`Resto diviso alla romana in ${shares} quote`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Errore split");
    } finally {
      setLoading(false);
    }
  };

  const handleDiscountApply = async (percent: number, managerPin?: string) => {
    if (!selectedTable || !discountLine) return;
    setDiscountError("");
    setLoading(true);
    try {
      const result = await edgeApi<{ bill: TableBill }>(
        `/api/pos/tables/${selectedTable.id}/discount`,
        {
          method: "POST",
          body: JSON.stringify({
            lineId: discountLine.id,
            discountPercent: percent,
            ...(managerPin ? { managerPin } : {}),
          }),
        },
      );
      setBill(result.bill);
      setDiscountLine(null);
      setMessage(`Sconto ${String(percent).replace(".", ",")}% applicato`);
    } catch (err) {
      setDiscountError(err instanceof Error ? err.message : "Sconto rifiutato");
    } finally {
      setLoading(false);
    }
  };

  const applyDiscountPreset = async (preset: LocationDiscountPreset, managerPin?: string) => {
    if (!selectedTable) return;
    setPresetPinError("");
    setLoading(true);
    setMessage("");
    try {
      const result = await edgeApi<{ bill: TableBill }>(
        `/api/pos/tables/${selectedTable.id}/discount-preset`,
        {
          method: "POST",
          body: JSON.stringify({
            percent: preset.percent,
            presetId: preset.id,
            presetLabel: preset.label,
            ...(managerPin ? { managerPin } : {}),
          }),
        },
      );
      setBill(result.bill);
      setPendingPreset(null);
      setMessage(`Sconto "${preset.label}" applicato a tutte le righe`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Sconto non applicato";
      if (msg.includes("PIN manager") && !managerPin) {
        setPendingPreset(preset);
        setPresetPinError("");
      } else {
        setPresetPinError(msg);
        setMessage(msg);
      }
    } finally {
      setLoading(false);
    }
  };

  const handlePresetClick = (preset: LocationDiscountPreset) => {
    if (preset.percent > pinDiscountThreshold) {
      setPendingPreset(preset);
      setPresetPinError("");
      return;
    }
    void applyDiscountPreset(preset);
  };

  const clearDiscountPresets = async () => {
    if (!selectedTable) return;
    setLoading(true);
    try {
      const result = await edgeApi<{ bill: TableBill }>(
        `/api/pos/tables/${selectedTable.id}/discount-clear`,
        { method: "POST" },
      );
      setBill(result.bill);
      setMessage("Sconti rimossi dal conto");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Errore rimozione sconti");
    } finally {
      setLoading(false);
    }
  };

  const hasBillDiscounts = Boolean(
    bill?.lines.some((l) => l.discountPercent && l.discountPercent > 0) ||
      (bill?.discountAmount ?? 0) > 0 ||
      bill?.coverWaived,
  );

  const handleTableDiscount = async (req: TableDiscountRequest) => {
    if (!selectedTable) return;
    setTableDiscountError("");
    setLoading(true);
    try {
      let result: { bill: TableBill };
      if (req.kind === "percent") {
        result = await edgeApi<{ bill: TableBill }>(`/api/pos/tables/${selectedTable.id}/discount-preset`, {
          method: "POST",
          body: JSON.stringify({
            percent: req.percent,
            presetLabel: `Sconto ${String(req.percent).replace(".", ",")}%`,
            ...(req.managerPin ? { managerPin: req.managerPin } : {}),
          }),
        });
        setMessage(`Sconto ${String(req.percent).replace(".", ",")}% applicato a tutte le righe`);
      } else if (req.kind === "amount") {
        result = await edgeApi<{ bill: TableBill }>(`/api/pos/tables/${selectedTable.id}/discount-amount`, {
          method: "POST",
          body: JSON.stringify({ amount: req.amount, managerPin: req.managerPin }),
        });
        setMessage(`Sconto € ${req.amount.toFixed(2).replace(".", ",")} applicato al conto`);
      } else {
        result = await edgeApi<{ bill: TableBill }>(`/api/pos/tables/${selectedTable.id}/cover-waive`, {
          method: "POST",
          body: JSON.stringify({ waived: req.waived, managerPin: req.managerPin }),
        });
        setMessage(req.waived ? "Coperti tolti dal conto" : "Coperti rimessi nel conto");
      }
      setBill(result.bill);
      setShowTableDiscount(false);
    } catch (err) {
      setTableDiscountError(err instanceof Error ? err.message : "Sconto non applicato");
    } finally {
      setLoading(false);
    }
  };

  const analyticCheck = bill?.analyticSplit?.checks.find((c) => c.id === analyticCheckId);
  const payAmount =
    analyticCheck?.total ?? bill?.romanSplit?.nextShareAmount ?? bill?.total ?? 0;
  const isRomanPay = Boolean(bill?.romanSplit && bill.romanSplit.remainingShares > 0);
  const isAnalyticPay = Boolean(analyticCheckId && analyticCheck && !analyticCheck.paid);
  const hasAnalyticSplit = Boolean(bill?.analyticSplit);
  const hasActiveSplitUi = Boolean(bill?.romanSplit || hasAnalyticSplit);
  // Con il resto alla romana in corso si può annullare solo quello, finché non è stata incassata una quota.
  const splitAlreadyPaid = Boolean(
    bill?.romanSplit
      ? bill.romanSplit.paidShares > 0
      : bill?.analyticSplit?.checks.some((c) => c.paid),
  );

  const openPayment = (requestId?: string, checkId?: string) => {
    if (cashClosed) {
      setMessage("Cassa chiusa — l'operatore cassa deve aprire il servizio per incassare, inviare comande e aprire ordini al banco");
      return;
    }
    setPaymentMethod("CASH");
    setDocumentType("RECEIPT");
    setInvoiceCustomer(EMPTY_INVOICE_CUSTOMER);
    setFullMealReceipt(false);
    setCashAmount("");
    setMealVoucherAmount("");
    setRemainderMethod("CASH");
    setRemainderCashAmount("");
    setPaymentRequestId(requestId);
    setAnalyticCheckId(checkId);
    setPaymentError("");
    setMessage("");
    setWorkspace("payment");
  };

  const handlePaymentMethod = (method: PaymentChoice) => {
    setPaymentMethod(method);
    if (method === "MEAL_VOUCHER") {
      setDocumentType("RECEIPT");
      setInvoiceCustomer(EMPTY_INVOICE_CUSTOMER);
      setFullMealReceipt(false);
    }
  };

  const handlePay = async () => {
    if (!selectedTable || !bill || !operator) return;
    // Doppio tocco: lo stato "loading" arriva dopo, il ref subito.
    if (payInFlightRef.current) return;
    const amount = payAmount;

    let paymentBody: Record<string, unknown> = {
      operatorId: operator.id,
      operatorName: `${operator.firstName} ${operator.lastName}`,
      paymentRequestId,
      splitMode: isAnalyticPay ? "ANALYTIC" : isRomanPay ? "ROMAN" : "FULL",
      checkId: analyticCheckId,
      documentType,
      invoiceCustomer: documentType === "INVOICE" ? invoiceCustomer : undefined,
      fullMealReceipt: documentType === "INVOICE" && fullMealReceipt,
      resumePendingId: resumePendingRef.current,
    };

    if (amount <= 0) {
      // Conto azzerato (sconto 100%): nessun incasso, documento di omaggio.
      paymentBody.paymentMethod = "OTHER";
    } else if (paymentMethod === "MEAL_VOUCHER") {
      const voucher = parsePaymentAmount(mealVoucherAmount);
      if (voucher <= 0 || voucher > amount + 0.001) {
        setPaymentError("Importo buono non valido");
        return;
      }
      const remainder = Math.round((amount - voucher) * 100) / 100;
      if (remainder > 0.009) {
        if (remainderMethod === "CASH") {
          const received = parsePaymentAmount(remainderCashAmount);
          if (received < remainder) {
            setPaymentError("Importo contanti insufficiente per il saldo");
            return;
          }
          paymentBody.paymentSplits = [
            { paymentMethod: "MEAL_VOUCHER", amount: voucher },
            { paymentMethod: "CASH", amount: remainder, amountReceived: received },
          ];
        } else {
          paymentBody.paymentSplits = [
            { paymentMethod: "MEAL_VOUCHER", amount: voucher },
            { paymentMethod: "POS", amount: remainder },
          ];
        }
      } else {
        paymentBody.paymentMethod = "MEAL_VOUCHER";
        paymentBody.paymentSplits = [{ paymentMethod: "MEAL_VOUCHER", amount: voucher }];
      }
    } else if (paymentMethod === "CASH_POS") {
      // Importo diviso liberamente: es. 300 € = 100 contanti + 200 POS
      const cash = Math.round(parsePaymentAmount(cashAmount) * 100) / 100;
      const pos = Math.round((amount - cash) * 100) / 100;
      if (cash <= 0 || pos <= 0.009) {
        setPaymentError("Indica la parte in contanti (minore del totale): il resto va su POS");
        return;
      }
      paymentBody.paymentSplits = [
        { paymentMethod: "CASH", amount: cash, amountReceived: cash },
        { paymentMethod: "POS", amount: pos },
      ];
    } else if (paymentMethod === "CASH") {
      const received = parsePaymentAmount(cashAmount);
      if (received < amount) {
        setPaymentError("Importo insufficiente");
        return;
      }
      paymentBody.paymentMethod = paymentMethod;
      paymentBody.amountReceived = received;
    } else {
      paymentBody.paymentMethod = paymentMethod;
    }

    payInFlightRef.current = true;
    setLoading(true);
    setMessage("");
    setPaymentError("");
    try {
      const result = await edgeApi<{
        change?: number;
        receipt: { id: string; fiscalNote?: string };
        status: string;
        romanSplitComplete?: boolean;
        paidShares?: number;
        totalShares?: number;
        invoice?: {
          id: string;
          invoiceNumber: string;
          jsonPath: string;
          xmlPath: string;
          syncQueued: boolean;
        };
        bill: TableBill | null;
      }>(`/api/pos/tables/${selectedTable.id}/pay`, {
        method: "POST",
        body: JSON.stringify(paymentBody),
      });
      setPaymentResult({
        change: result.change,
        receiptId: result.receipt.id,
        romanSplitComplete: result.romanSplitComplete,
        paidShares: result.paidShares,
        totalShares: result.totalShares,
        documentType,
        invoiceNumber: result.invoice?.invoiceNumber,
        invoiceId: result.invoice?.id,
      });
      setWorkspace("main");
      setCashAmount("");
      setMealVoucherAmount("");
      setRemainderCashAmount("");
      setInvoiceCustomer(EMPTY_INVOICE_CUSTOMER);
      setFullMealReceipt(false);
      setDocumentType("RECEIPT");
      setPaymentRequestId(undefined);
      setAnalyticCheckId(undefined);
      setPendingPayments((prev) => prev.filter((p) => p.requestId !== paymentRequestId));
      loadPendingPayments();
      loadCounterOrders();

      if (result.status === "FREE") {
        setMessage(
          result.invoice
            ? `Fattura n. ${result.invoice.invoiceNumber} emessa — sync cloud in coda`
            : `Pagamento completato — scontrino ${result.receipt.id}`,
        );
        setSelectedTable(null);
        setBill(null);
      } else {
        setBill(result.bill);
        setMessage(
          result.invoice
            ? `Quota ${result.paidShares}/${result.totalShares} — fattura n. ${result.invoice.invoiceNumber}`
            : `Quota ${result.paidShares}/${result.totalShares} pagata — scontrino ${result.receipt.id}`,
        );
      }
      loadTables();
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === "RECEIPT_PENDING_VERIFICATION" && selectedTable) {
        // L'RT non ha risposto: serve il controllo di un responsabile prima di incassare ancora.
        try {
          const list = await edgeApi<{ pending: PendingReceiptInfo[] }>("/api/pos/pending-receipts");
          const mine = list.pending.find((p) => p.tableId === selectedTable.id);
          if (mine) {
            setPendingVerifyError("");
            setPendingVerify(mine);
          }
        } catch {
          /* se non si legge l'elenco resta il messaggio d'errore */
        }
      }
      setPaymentError(err instanceof Error ? err.message : "Errore pagamento");
    } finally {
      resumePendingRef.current = undefined;
      payInFlightRef.current = false;
      setLoading(false);
    }
  };

  const resolvePendingReceipt = async (
    outcome: "ISSUED" | "NOT_ISSUED",
    pin: string,
    rtDocumentNumber: string,
  ) => {
    if (!pendingVerify) return;
    setPendingVerifyError("");
    try {
      await edgeApi(`/api/pos/tables/${pendingVerify.tableId}/pending-receipt/resolve`, {
        method: "POST",
        body: JSON.stringify({ pin, outcome, rtDocumentNumber: rtDocumentNumber || undefined }),
      });
    } catch (err) {
      setPendingVerifyError(err instanceof Error ? err.message : "Errore verifica");
      return;
    }
    const id = pendingVerify.id;
    setPendingVerify(null);
    setPaymentError("");
    if (outcome === "ISSUED") {
      // Lo scontrino è già uscito: si registra l'incasso senza riemetterlo.
      resumePendingRef.current = id;
      await handlePay();
    } else {
      setMessage("Sbloccato: puoi riprovare l'incasso");
    }
  };

  const allPhysicalTables = useMemo(() => tables.filter((t) => !t.isVirtual), [tables]);

  const filteredTables = useMemo(
    () =>
      filterTablesByRoom(tables, selectedRoomId || null, rooms.length).filter(
        (t) => !t.mergedIntoTableId,
      ),
    [tables, selectedRoomId, rooms.length],
  );
  const displayTables = useMemo(() => {
    const internalRoom = rooms.find((room) => room.name.trim().toLowerCase().includes("interna"));
    const internalMinX = tables
      .filter((t) => !t.isVirtual && internalRoom && t.roomId === internalRoom.id)
      .reduce<number | null>((min, t) => (min == null ? t.x : Math.min(min, t.x)), null);
    const baseX = internalMinX ?? filteredTables.reduce<number | null>(
      (min, t) => (min == null ? t.x : Math.min(min, t.x)),
      null,
    );
    if (baseX == null) return filteredTables;
    return filteredTables.map((t) => ({ ...t, x: t.x - baseX }));
  }, [filteredTables, rooms, tables]);

  const activeRoomName = useMemo(
    () => rooms.find((room) => room.id === selectedRoomId)?.name,
    [rooms, selectedRoomId],
  );
  const unifiedMenuItems = useMemo<UnifiedMenuItem[]>(() => {
    const roomItems = rooms.map((room) => ({
      id: `room:${room.id}`,
      label: `Sala ${room.name}`,
      channel: "SALA" as const,
      roomId: room.id,
    }));
    return [
      ...roomItems,
      { id: "channel:ASPORTO", label: "Asporto", channel: "ASPORTO" as const },
      { id: "channel:DELIVERY", label: "Delivery", channel: "DELIVERY" as const },
    ];
  }, [rooms]);

  const tableStatusSummary = useMemo(() => {
    const counts: Partial<Record<TableStatus, number>> = {};
    for (const t of filteredTables) {
      counts[t.status] = (counts[t.status] ?? 0) + 1;
    }
    return counts;
  }, [filteredTables]);

  const openTableCount = useMemo(
    () => allPhysicalTables.filter((t) => t.status !== "FREE").length,
    [allPhysicalTables],
  );

  const selectedUnifiedItemId = useMemo(() => {
    if (channelFilter === "SALA") return selectedRoomId ? `room:${selectedRoomId}` : "room:none";
    return `channel:${channelFilter}`;
  }, [channelFilter, selectedRoomId]);

  const operatorRoleLabel = useMemo(() => {
    if (!operator) return "—";
    if (operator.role === "USER_ADMIN") return "User Admin";
    if (operator.role === "CASHIER") return "Cassiere";
    if (operator.role === "WAITER") return "Cameriere";
    return operator.role;
  }, [operator]);
  const operatorInitials = useMemo(() => {
    if (!operator) return "";
    const a = operator.firstName?.[0] ?? "";
    const b = operator.lastName?.[0] ?? "";
    return `${a}${b}`.toUpperCase();
  }, [operator]);

  const handleProfilePinReset = async () => {
    if (!operator) return;
    if (!/^[0-9]{4}$/.test(profilePin)) {
      setProfilePinError("Il PIN deve avere 4 cifre numeriche.");
      return;
    }
    if (profilePin !== profilePinConfirm) {
      setProfilePinError("I PIN non coincidono.");
      return;
    }
    setProfileSaving(true);
    setProfilePinError("");
    try {
      await edgeApi(`/api/staff/${operator.id}`, {
        method: "PATCH",
        body: JSON.stringify({ pin: profilePin }),
      });
      setProfilePin("");
      setProfilePinConfirm("");
      setMessage("PIN aggiornato");
      setShowProfileModal(false);
    } catch (err) {
      setProfilePinError(err instanceof Error ? err.message : "Errore aggiornamento PIN");
    } finally {
      setProfileSaving(false);
    }
  };

  if (!operator) {
    return (
      <main className="flex h-dvh flex-col items-center justify-center overflow-y-auto p-6">
        <div className="w-full max-w-sm space-y-6">
          <div className="text-center">
            <h1 className="text-2xl font-bold">Cassa</h1>
            {locationName && (
              <p className="text-sm text-[hsl(var(--pg-muted-foreground))]">{locationName}</p>
            )}
          </div>
          <PinPad pin={pin} onChange={setPin} onComplete={verifyPin} error={pinError} />
        </div>
      </main>
    );
  }

  return (
    <div className="grid h-dvh grid-rows-[auto_minmax(0,1fr)] overflow-hidden bg-[hsl(var(--pg-background))]">
      <CassaHeader
        operatorName={`${operator.firstName} ${operator.lastName}`}
        locationName={locationName}
        connected={connected}
        connectionDetail={
          wsInfo.state === "connecting"
            ? "ricollego…"
            : wsInfo.nextRetryInSec != null
              ? `riprovo tra ${wsInfo.nextRetryInSec} s`
              : undefined
        }
        cloud={cloud}
        syncQueue={syncQueue}
        onReconnectCloud={operator.role === "USER_ADMIN" ? () => setShowCloudReconnect(true) : undefined}
        cashSession={cashStatus ? cashStatus.session : undefined}
        canOperateCash={canOperateCash}
        openTableCount={openTableCount}
        pendingPaymentCount={pendingPayments.length}
        canManage={canComanda}
        onOpenTables={() => setWorkspace("openTables")}
        onReservations={() => setWorkspace("reservations")}
        onDocumentList={() => setShowDocumentList(true)}
        onPrintQueue={() => setShowPrintQueue(true)}
        networkLevel={connected ? (network?.overall ?? null) : "error"}
        onNetworkStatus={() => setShowNetwork(true)}
        onClosureHistory={() => setShowClosureHistory(true)}
        onClosureDay={() => setConfirmClosure(true)}
        onInternalClosure={() => setShowInternalClosureWizard(true)}
        onOpenCash={() => setShowCashOpen(true)}
        onCloseCash={() => setShowCashClose(true)}
        onCashMovements={() => setShowCashMovements(true)}
        onOperatorShifts={() => setShowOperatorShifts(true)}
        onAdmin={operator.role === "USER_ADMIN" ? onAdmin : undefined}
        onProfile={() => setShowProfileModal(true)}
        onLogout={() => setConfirmLogout(true)}
      />
      {showCloudReconnect && (
        <CloudReconnectModal
          onClose={() => setShowCloudReconnect(false)}
          onDone={(name) => {
            setShowCloudReconnect(false);
            setMessage(`Cassa ricollegata al Cloud${name ? ` (${name})` : ""}: il menu si aggiorna entro un minuto.`);
            refreshCloud();
          }}
        />
      )}

      <div className="flex min-h-0 flex-col overflow-hidden">
      {venueCapacityWarning && (
        <div className="shrink-0 border-b border-orange-500/40 bg-orange-500/15 px-4 py-2 text-sm text-orange-900">
          <strong>Capienza sede:</strong> {venueCapacityWarning}
        </div>
      )}
      {cashClosed && (
        <div
          role="alert"
          className="shrink-0 flex items-center justify-between gap-2 border-b border-amber-500/40 bg-amber-500/15 px-4 py-2 text-sm text-amber-900"
        >
          <span>
            <strong>Cassa chiusa</strong> — incassi, invio comande e ordini al banco sono
            bloccati, anche sui palmari.
            {activeShiftReminderWindow
              ? ` Oggi si lavora ${activeShiftReminderWindow.start}–${activeShiftReminderWindow.end}.`
              : ""}
            {!canOperateCash ? " Solo l'operatore cassa può aprirla." : ""}
          </span>
          {canOperateCash && (
            <button
              type="button"
              className="shrink-0 font-medium underline underline-offset-2"
              onClick={() => setShowCashOpen(true)}
            >
              Apri cassa
            </button>
          )}
        </div>
      )}
      {runtimeRestore && runtimeRestore.restoredAt !== dismissedRestoreAt && (
        <div className="flex shrink-0 items-start justify-between gap-2 border-b border-blue-500/30 bg-blue-500/10 px-4 py-2 text-sm">
          <span>
            <strong>
              ℹ L'Edge si è riavviato alle{" "}
              {new Date(runtimeRestore.restoredAt).toLocaleTimeString("it-IT", {
                hour: "2-digit",
                minute: "2-digit",
              })}
            </strong>{" "}
            — ripristinati {runtimeRestore.openTables} tavoli aperti
            {runtimeRestore.openCounterOrders > 0 ? ` e ${runtimeRestore.openCounterOrders} asporto/delivery` : ""}.
            {runtimeRestore.releasedLocks > 0
              ? ` ${runtimeRestore.releasedLocks} tavoli in uso sono stati sbloccati.`
              : ""}{" "}
            Ricontrolla la sala.
            {runtimeRestore.errors.length > 0 && (
              <span className="block text-[hsl(var(--pg-danger))]">
                ⚠ Alcuni dati non sono stati ripristinati: {runtimeRestore.errors.join(" · ")}
              </span>
            )}
          </span>
          <Button
            variant="outline"
            className="h-9 shrink-0"
            onClick={() => {
              setDismissedRestoreAt(runtimeRestore.restoredAt);
              try {
                localStorage.setItem(RESTORE_DISMISSED_KEY, runtimeRestore.restoredAt);
              } catch {
                // archivio locale non disponibile: l'avviso tornerà al prossimo caricamento
              }
            }}
          >
            Chiudi
          </Button>
        </div>
      )}
      {devicePairing === "off" && (
        <div className="shrink-0 border-b border-[hsl(var(--pg-danger))]/40 bg-[hsl(var(--pg-danger))]/10 px-4 py-2 text-sm">
          <strong>🔓 Abbinamento dispositivi disattivato</strong> — qualsiasi telefono sul Wi-Fi del locale può
          aprire tavoli e mandare comande senza PIN. È solo per le emergenze: togli{" "}
          <code className="rounded bg-[hsl(var(--pg-muted))] px-1">DEVICE_PAIRING=off</code> dalla configurazione
          (edge.env) e riavvia l&apos;app appena possibile.
        </div>
      )}
      {printersDown.length > 0 && (
        <div className="shrink-0 border-b border-[hsl(var(--pg-danger))]/40 bg-[hsl(var(--pg-danger))]/10 px-4 py-2">
          <div className="flex items-center justify-between gap-2 text-sm">
            <span>
              <strong>🖨 Stampanti</strong> —{" "}
              {printersDown
                .map((p) => `${p.name}: ${p.message}${p.pendingJobs > 0 ? ` (${p.pendingJobs} in attesa)` : ""}`)
                .join(" · ")}
            </span>
            <Button variant="outline" className="h-9 shrink-0" onClick={() => setShowPrintQueue(true)}>
              Coda di stampa
            </Button>
          </div>
        </div>
      )}
      {printAlerts.length > 0 && (
        <div className="shrink-0 space-y-1 border-b border-[hsl(var(--pg-border))] px-4 py-2">
          {printAlerts.map((a) => (
            <div
              key={a.id}
              className={`flex items-start justify-between gap-2 rounded-md px-2 py-1 text-sm ${
                a.level === "error"
                  ? "bg-[hsl(var(--pg-danger))]/10"
                  : a.level === "warning"
                    ? "bg-yellow-500/15"
                    : "bg-[hsl(var(--pg-muted))]"
              }`}
            >
              <span>
                {a.level === "error" ? (
                  <>
                    <strong>⚠ Stampa non riuscita ({a.at})</strong> — {a.messages.join(" · ")}. Avvisa la
                    cucina e controlla la stampante.
                  </>
                ) : (
                  <>
                    <strong>{a.level === "warning" ? "🖨 Stampa dirottata" : "🖨 Stampa recuperata"} ({a.at})</strong>{" "}
                    — {a.messages.join(" · ")}
                    {a.level === "warning" ? ". Porta il ticket al reparto." : "."}
                  </>
                )}
              </span>
              <div className="flex shrink-0 gap-2">
                {a.level === "error" && (
                  <Button variant="outline" className="h-9" onClick={() => setShowPrintQueue(true)}>
                    Coda
                  </Button>
                )}
                <Button
                  variant="outline"
                  className="h-9"
                  onClick={() => setPrintAlerts((prev) => prev.filter((x) => x.id !== a.id))}
                >
                  Chiudi
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
      {pendingPayments.length > 0 && (
        <div className="shrink-0 space-y-1 border-b border-yellow-500/30 bg-yellow-500/10 px-4 py-2">
          {pendingPayments.map((p) => (
            <div key={p.requestId} className="flex items-center justify-between gap-2 text-sm">
              <span>
                Pagamento richiesto: <strong>{p.tableLabel}</strong> € {p.total.toFixed(2)} —{" "}
                {p.operatorName}
              </span>
              <Button
                className="h-9 shrink-0"
                onClick={() => {
                  openTable(p.tableId, p.requestId);
                  openPayment(p.requestId);
                }}
              >
                Incassa
              </Button>
            </div>
          ))}
        </div>
      )}

      {message && workspace !== "payment" && (
        <p className="shrink-0 bg-[hsl(var(--pg-muted))] px-4 py-2 text-sm">{message}</p>
      )}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {workspace === "openTables" ? (
          <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-3">
            <OpenTablesModal
              embedded
              rooms={rooms}
              onClose={() => setWorkspace("main")}
              onSelectTable={(tableId) => {
                setWorkspace("main");
                void openTableById(tableId);
              }}
            />
          </section>
        ) : workspace === "reservations" && operator ? (
          <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-3">
            <ReservationsModal
              embedded
              operatorId={operator.id}
              operatorName={`${operator.firstName} ${operator.lastName}`}
              rooms={rooms}
              tables={tables}
              onClose={() => setWorkspace("main")}
              onOpenTable={(tableId) => {
                setWorkspace("main");
                void openTableById(tableId);
                loadTables();
              }}
            />
          </section>
        ) : workspace === "payment" && bill ? (
          <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <PaymentScreen
              title={
                isAnalyticPay
                  ? `Pagamento ${analyticCheck?.label ?? "conto"}`
                  : isRomanPay
                    ? "Quota split romano"
                    : "Pagamento"
              }
              tableLabel={bill.tableLabel}
              billLines={
                isAnalyticPay && analyticCheck
                  ? bill.lines
                      .filter((line) => analyticCheck.lineIds.includes(line.id))
                      .map((line) => ({
                        name: line.name,
                        quantity: line.quantity,
                        lineTotal: line.lineTotal,
                      }))
                  : bill.lines
                      .filter((line) => !line.id.startsWith("__cover_charge__") || line.lineTotal > 0)
                      .map((line) => ({
                        name: line.name,
                        quantity: line.quantity,
                        lineTotal: line.lineTotal,
                      }))
              }
              amount={payAmount}
              method={paymentMethod}
              onMethod={handlePaymentMethod}
              documentType={documentType}
              onDocumentType={setDocumentType}
              invoiceCustomer={invoiceCustomer}
              onInvoiceCustomer={setInvoiceCustomer}
              fullMealReceipt={fullMealReceipt}
              onFullMealReceipt={setFullMealReceipt}
              fullMealAvailable={!isRomanPay && !isAnalyticPay}
              cashAmount={cashAmount}
              onCashAmount={setCashAmount}
              mealVoucherPresets={mealVoucherPresets}
              mealVoucherAmount={mealVoucherAmount}
              onMealVoucherAmount={setMealVoucherAmount}
              remainderMethod={remainderMethod}
              onRemainderMethod={setRemainderMethod}
              remainderCashAmount={remainderCashAmount}
              onRemainderCashAmount={setRemainderCashAmount}
              loading={loading}
              error={paymentError}
              onConfirm={() => void handlePay()}
              onCancel={() => {
                setPaymentError("");
                setWorkspace("main");
              }}
            />
          </section>
        ) : (
        <>
        {!isComandaMode && (
        <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-3">
          <div className="mb-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-2">
            {unifiedMenuItems.map((item) => (
              <Button
                key={item.id}
                className="h-9 px-3 text-sm"
                variant={selectedUnifiedItemId === item.id ? "default" : "outline"}
                onClick={() => {
                  if (item.channel === "SALA") {
                    if (item.roomId) setSelectedRoomId(item.roomId);
                    handleChannelFilter("SALA");
                    return;
                  }
                  handleChannelFilter(item.channel);
                }}
              >
                {item.label}
              </Button>
            ))}
            </div>
            {channelFilter === "SALA" ? (
            <p className="text-xs text-[hsl(var(--pg-muted-foreground))]">
              {filteredTables.length}{" "}
              {filteredTables.length === 1 ? "tavolo" : "tavoli"}
              {activeRoomName ? ` · ${activeRoomName}` : " in sala"}
            </p>
            ) : (
            <p className="text-xs text-[hsl(var(--pg-muted-foreground))]">
              {counterOrders.length}{" "}
              {counterOrders.length === 1 ? "ordine attivo" : "ordini attivi"}
            </p>
            )}
            </div>
          </div>

          {channelFilter === "SALA" ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <TableMapViewport tables={displayTables} maxScale={1.15} align="start" className="!p-0">
              {(scale) =>
                displayTables.length === 0 ? (
                  <p className="absolute inset-0 flex items-center justify-center px-6 text-center text-sm text-[hsl(var(--pg-muted-foreground))]">
                    {rooms.length > 1 && activeRoomName
                      ? `Nessun tavolo in ${activeRoomName} — configura la mappa da Admin → Sala`
                      : "Nessun tavolo in sala — configura la mappa da Admin → Sala"}
                  </p>
                ) : (
                  displayTables.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      disabled={lockPending === t.id}
                      onClick={() => selectTable(filteredTables.find((row) => row.id === t.id) ?? t)}
                      style={{
                        position: "absolute",
                        left: t.x,
                        top: t.y,
                        width: t.width,
                        height: t.height,
                      }}
                      className={`flex min-h-[42px] min-w-[42px] flex-col items-center justify-center gap-0.5 overflow-hidden rounded-lg border-2 border-white/20 px-1 text-white shadow-md transition active:scale-[0.97] ${STATUS_COLORS[t.status] ?? "bg-gray-500"} ${selectedTable?.id === t.id ? "ring-4 ring-white ring-offset-2 ring-offset-[hsl(var(--pg-background))]" : ""} ${lockPending === t.id ? "opacity-50" : ""}`}
                    >
                      <span
                        className={`max-w-full truncate px-1 font-bold leading-tight ${tableLabelFontClass(t.label, t.width * scale)}`}
                      >
                        {formatTableLabel(t.label)}
                      </span>
                      {(formatUnionGuests(t, tables) || "") && (
                        <span className="text-2xs font-medium opacity-90">
                          {formatUnionGuests(t, tables)}
                        </span>
                      )}
                      {t.status !== "FREE" && t.openedAt && (
                        <span className="text-2xs font-medium tabular-nums opacity-85">
                          {formatOpenedElapsed(t.openedAt, nowMs)}
                        </span>
                      )}
                      {t.lockedByName && t.status === "LOCKED" && (
                        <span className="max-w-full truncate px-1 text-2xs opacity-90">
                          {t.lockedByName}
                        </span>
                      )}
                    </button>
                  ))
                )
              }
            </TableMapViewport>

            <div className="flex flex-wrap gap-x-4 gap-y-2 border-t border-[hsl(var(--pg-border))] px-4 py-2.5 text-xs text-[hsl(var(--pg-muted-foreground))]">
              {(Object.keys(STATUS_COLORS) as TableStatus[]).map((status) => (
                <span key={status} className="flex items-center gap-1.5">
                  <span className={`h-2.5 w-2.5 rounded-full ${STATUS_COLORS[status].split(" ")[0]}`} />
                  {TABLE_STATUS_LABELS[status]}
                  {tableStatusSummary[status] != null && tableStatusSummary[status]! > 0 && (
                    <span className="tabular-nums text-[hsl(var(--pg-foreground))]">
                      ({tableStatusSummary[status]})
                    </span>
                  )}
                </span>
              ))}
            </div>
          </div>
          ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[hsl(var(--pg-border))] bg-[hsl(var(--pg-muted))]/20">
            <div className="flex items-start justify-between gap-3 border-b border-[hsl(var(--pg-border))] px-4 py-3">
              <div className="min-w-0 flex-1">
                {showCounterModal ? (
                  <>
                    <h2 className="text-xl font-bold capitalize">Nuovo ordine {counterChannelLabel}</h2>
                    <p className="text-sm text-[hsl(var(--pg-muted-foreground))]">
                      Compila i dati qui sotto e conferma con Ok
                    </p>
                  </>
                ) : selectedTable && bill ? (
                  <>
                    <button
                      type="button"
                      className="mb-1 text-xs text-[hsl(var(--pg-primary))] hover:underline"
                      onClick={() => {
                        setSelectedTable(null);
                        setBill(null);
                        setPaymentResult(null);
                      }}
                    >
                      ← Lista ordini {counterChannelLabel}
                    </button>
                    <h2 className="text-xl font-bold">{bill.tableLabel}</h2>
                    <p className="text-sm text-[hsl(var(--pg-muted-foreground))]">
                      {selectedTable.status}
                      {bill.counterOrder?.scheduledLabel && (
                        <span> · {bill.counterOrder.scheduledLabel}</span>
                      )}
                      <span> · € {bill.total.toFixed(2)}</span>
                    </p>
                    {bill.counterOrder && (
                      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-sm text-[hsl(var(--pg-muted-foreground))]">
                        {bill.counterOrder.customerName && (
                          <span>{bill.counterOrder.customerName}</span>
                        )}
                        {bill.counterOrder.phone && <span>{bill.counterOrder.phone}</span>}
                        {bill.counterOrder.address && <span>{bill.counterOrder.address}</span>}
                        {bill.counterOrder.broker && <span>{bill.counterOrder.broker}</span>}
                        {bill.counterOrder.notes && (
                          <span className="italic">Nota: {bill.counterOrder.notes}</span>
                        )}
                      </div>
                    )}
                  </>
                ) : selectedTable ? (
                  <>
                    <h2 className="text-xl font-bold">{selectedTable.label}</h2>
                    <p className="text-sm text-[hsl(var(--pg-muted-foreground))]">Caricamento conto…</p>
                  </>
                ) : (
                  <>
                    <h2 className="text-xl font-bold capitalize">{counterChannelLabel}</h2>
                    <p className="text-sm text-[hsl(var(--pg-muted-foreground))]">
                      Gestione ordini {counterChannelLabel}
                    </p>
                  </>
                )}
              </div>
              {canComanda && !showCounterModal && (
                <Button
                  className="h-10 shrink-0 px-4 text-sm"
                  disabled={cashClosed}
                  onClick={() =>
                    openCounterModal(channelFilter === "ASPORTO" ? "TAKEAWAY" : "DELIVERY")
                  }
                >
                  + Nuovo ordine
                </Button>
              )}
            </div>
            {showCounterModal ? (
              <CounterOrderModal
                embedded
                hideChannelTabs
                initialChannel={counterModalChannel}
                loading={loading}
                recentCustomers={recentCounterCustomers}
                onClose={() => setShowCounterModal(false)}
                onConfirm={(payload) => void handleCreateCounterOrder(payload)}
              />
            ) : (
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              {counterOrders.length === 0 ? (
                <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-3 text-center">
                  <p className="text-base font-medium">Nessun ordine attivo</p>
                  {canComanda ? (
                    <>
                      <p className="max-w-sm text-sm text-[hsl(var(--pg-muted-foreground))]">
                        Crea un nuovo ordine {counterChannelLabel} per iniziare a prendere comanda e incassare.
                      </p>
                      <Button
                        className="h-10 px-4"
                        disabled={cashClosed}
                        onClick={() =>
                          openCounterModal(channelFilter === "ASPORTO" ? "TAKEAWAY" : "DELIVERY")
                        }
                      >
                        + Nuovo ordine
                      </Button>
                    </>
                  ) : (
                    <p className="max-w-sm text-sm text-[hsl(var(--pg-muted-foreground))]">
                      Per creare ordini {counterChannelLabel} accedi come{" "}
                      <span className="font-medium text-[hsl(var(--pg-foreground))]">cassiere</span> o{" "}
                      <span className="font-medium text-[hsl(var(--pg-foreground))]">admin</span>.
                      I camerieri gestiscono solo i tavoli in sala.
                    </p>
                  )}
                </div>
              ) : (
                channelFilter === "DELIVERY" ? (
                  <DeliveryOrdersTable
                    orders={counterOrders}
                    selectedId={selectedTable?.id}
                    onSelect={selectCounterOrder}
                  />
                ) : (
                <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                  {counterOrders.map((order) => (
                    <button
                      key={order.id}
                      type="button"
                      onClick={() => selectCounterOrder(order)}
                      className={`rounded-xl border p-4 text-left transition active:scale-[0.99] ${
                        selectedTable?.id === order.id
                          ? "border-[hsl(var(--pg-primary))] bg-[hsl(var(--pg-primary))]/10 shadow-sm"
                          : "border-[hsl(var(--pg-border))] bg-[hsl(var(--pg-background))] hover:border-[hsl(var(--pg-primary))]/40"
                      }`}
                    >
                      <div className="mb-2 flex items-start justify-between gap-2">
                        <p className="text-lg font-bold">{order.label ?? order.displayNumber}</p>
                        <p className="font-semibold tabular-nums">€ {order.total.toFixed(2)}</p>
                      </div>
                      <p className="truncate text-sm text-[hsl(var(--pg-muted-foreground))]">
                        {order.customerName || "Cliente da banco"}
                        {order.phone ? ` · ${order.phone}` : ""}
                      </p>
                      <p className="mt-1 text-xs text-[hsl(var(--pg-muted-foreground))]">
                        {order.scheduledLabel} · {order.lineCount} articoli · {order.status}
                      </p>
                    </button>
                  ))}
                </div>
                )
              )}
            </div>
            )}
          </div>
          )}
        </section>
        )}

        {workspace === "main" && (!showCounterOrders || counterAsideOpen) && (
        <aside
          className={`flex min-h-0 shrink-0 flex-col overflow-hidden border-l border-[hsl(var(--pg-border))] ${
            isComandaMode ? "min-w-0 flex-1" : "w-full max-w-md lg:w-[28rem]"
          }`}
        >
          {comandaTable && operator ? (
            <ComandaWorkspace
              comanda={comanda}
              layout="cassa"
              table={comandaTable}
              tables={comandaTables}
              operator={operator}
              isOffline={!connected}
              cashClosed={cashClosed}
              message=""
              backLabel="← Conto"
              onLeave={() => void leaveComanda()}
              onEditGuests={() => {
                setGuestsModalError("");
                setShowEditGuestsModal(true);
              }}
              onOpenTransfer={() => setShowTransferModal(true)}
              showCashBanner={false}
            />
          ) : selectedTable && bill ? (
            <>
              <div className="border-b border-[hsl(var(--pg-border))] p-4">
                {!showCounterOrders && (
                  <>
                    <div className="mb-3 flex gap-2">
                      <Button
                        className="min-h-11 flex-1 text-sm"
                        variant={panelTab === "conto" ? "default" : "outline"}
                        onClick={() => setPanelTab("conto")}
                      >
                        Conto
                      </Button>
                      {canComanda && (
                        <Button
                          className="min-h-11 flex-1 text-sm"
                          variant={panelTab === "comanda" ? "default" : "outline"}
                          onClick={() => void enterComanda()}
                        >
                          Comanda
                        </Button>
                      )}
                    </div>
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <h2 className="truncate text-lg font-bold leading-tight">
                          {bill.tableLabel}
                        </h2>
                        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-sm">
                          <span
                            className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-semibold text-white ${
                              TABLE_STATUS_COLORS[selectedTable.status] ?? "bg-gray-500"
                            }`}
                          >
                            {TABLE_STATUS_LABELS[selectedTable.status] ?? selectedTable.status}
                          </span>
                          {!selectedTable.isVirtual && (
                            <button
                              type="button"
                              className="rounded-full border border-[hsl(var(--pg-border))] bg-[hsl(var(--pg-muted))]/40 px-2.5 py-0.5 text-xs font-semibold text-[hsl(var(--pg-foreground))] underline-offset-2 hover:underline"
                              onClick={() => {
                                setGuestsModalError("");
                                setShowEditGuestsModal(true);
                              }}
                            >
                              {formatUnionGuests(selectedTable, tables) || "Imposta coperti"}
                            </button>
                          )}
                          {bill.counterOrder?.scheduledLabel && (
                            <span className="text-[hsl(var(--pg-muted-foreground))]">
                              {bill.counterOrder.scheduledLabel}
                            </span>
                          )}
                          {bill.romanSplit && (
                            <span className="text-[hsl(var(--pg-muted-foreground))]">
                              Split {bill.romanSplit.paidShares}/{bill.romanSplit.shares}
                            </span>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="shrink-0 rounded px-2 py-1 text-lg leading-none text-[hsl(var(--pg-muted-foreground))] hover:bg-[hsl(var(--pg-muted))]/50"
                        onClick={() => {
                          if (
                            operator &&
                            selectedTable.status === "LOCKED" &&
                            selectedTable.lockedBy === operator.id
                          ) {
                            send("RELEASE_TABLE_LOCK", {
                              tableId: selectedTable.id,
                              operatorId: operator.id,
                            });
                          }
                          setSelectedTable(null);
                          setBill(null);
                          setPaymentResult(null);
                          loadTables();
                        }}
                        aria-label="Chiudi tavolo"
                        title="Chiudi tavolo"
                      >
                        ✕
                      </button>
                    </div>
                    {bill.counterOrder && (
                      <div className="mt-2 space-y-0.5 text-xs text-[hsl(var(--pg-muted-foreground))]">
                        {bill.counterOrder.customerName && (
                          <p>Cliente: {bill.counterOrder.customerName}</p>
                        )}
                        {bill.counterOrder.phone && <p>Tel: {bill.counterOrder.phone}</p>}
                        {bill.counterOrder.address && (
                          <p>Indirizzo: {bill.counterOrder.address}</p>
                        )}
                        {bill.counterOrder.broker && <p>Broker: {bill.counterOrder.broker}</p>}
                        {bill.counterOrder.notes && <p>Nota: {bill.counterOrder.notes}</p>}
                      </div>
                    )}
                  </>
                )}
                {showCounterOrders && (
                  <div className="flex gap-2">
                    <Button
                      className="min-h-11 flex-1 text-sm"
                      variant={panelTab === "conto" ? "default" : "outline"}
                      onClick={() => setPanelTab("conto")}
                    >
                      Conto
                    </Button>
                    {canComanda && (
                      <Button
                        className="min-h-11 flex-1 text-sm"
                        variant={panelTab === "comanda" ? "default" : "outline"}
                        onClick={() => void enterComanda()}
                      >
                        Comanda
                      </Button>
                    )}
                  </div>
                )}
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto p-4">
                {bill.lines.length === 0 ? (
                  <div className="flex flex-col items-center gap-4 py-8 text-center">
                    <p className="text-sm text-[hsl(var(--pg-muted-foreground))]">
                      Nessuna voce in conto
                    </p>
                    {canComanda && (
                      <Button
                        className="h-12 w-full max-w-xs text-base"
                        disabled={lockPending === selectedTable.id}
                        onClick={() => void enterComanda()}
                      >
                        + Aggiungi articoli
                      </Button>
                    )}
                  </div>
                ) : hasAnalyticSplit && !bill.romanSplit ? (
                  <AnalyticSplitPanel
                    bill={bill}
                    onUpdated={() => selectedTable && void loadBill(selectedTable.id)}
                    onPayCheck={(checkId) => openPayment(undefined, checkId)}
                    onPayRest={() => setPayPrepareOpen(true)}
                    onRomanRest={(shares) => void handleStartRomanRest(shares)}
                  />
                ) : (
                  <ul className="space-y-2">
                    {bill.lines.map((line) => (
                      <li key={line.id}>
                        <div className="flex min-h-12 w-full items-center justify-between gap-2 border-b border-[hsl(var(--pg-border))]/50 pb-2 text-sm">
                          <span className="min-w-0 flex-1">
                            {line.quantity}× {line.name}
                            {line.discountPercent ? ` (−${line.discountPercent}%)` : ""}
                          </span>
                          <span className="shrink-0 font-medium tabular-nums">
                            € {line.lineTotal.toFixed(2)}
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            className="min-h-10 shrink-0 px-3 text-xs"
                            onClick={() => setDiscountLine(line)}
                          >
                            Sconto
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="shrink-0 space-y-3 border-t border-[hsl(var(--pg-border))] p-4">
                <div className="flex justify-between text-xl font-bold">
                  <span>Totale</span>
                  <span className="tabular-nums">€ {bill.total.toFixed(2)}</span>
                </div>

                {bill.romanSplit && bill.romanSplit.nextShareAmount != null && (
                  <p className="text-sm text-purple-600">
                    Prossima quota: € {bill.romanSplit.nextShareAmount.toFixed(2)} (
                    {bill.romanSplit.paidShares + 1}/{bill.romanSplit.shares})
                  </p>
                )}

                <div className="grid grid-cols-3 gap-2">
                  <Button
                    variant="outline"
                    className="min-h-14 text-base"
                    onClick={() => setContoMoreOpen(true)}
                  >
                    Altro
                  </Button>
                  <Button
                    variant="outline"
                    className="min-h-14 text-base"
                    disabled={loading || bill.lines.length === 0}
                    onClick={() => setConfirmPrebill(true)}
                  >
                    Preconto
                  </Button>
                  {!hasAnalyticSplit || bill.romanSplit ? (
                    <Button
                      className="min-h-14 text-lg"
                      disabled={loading || bill.lines.length === 0 || cashClosed}
                      title={cashClosed ? "Turno non attivo — avvia il turno per incassare" : undefined}
                      onClick={() => {
                        if (isRomanPay || bill.romanSplit) {
                          openPayment(paymentRequestId);
                          return;
                        }
                        setPayPrepareOpen(true);
                      }}
                    >
                      {isRomanPay ? `PAGA € ${payAmount.toFixed(2)}` : "PAGA"}
                    </Button>
                  ) : (
                    <Button
                      className="min-h-14 text-sm"
                      variant="outline"
                      disabled={loading || splitAlreadyPaid}
                      title={
                        splitAlreadyPaid
                          ? "Hai già incassato un conto: termina lo split"
                          : "Torna al pagamento intero"
                      }
                      onClick={() => setConfirmCancelSplit(true)}
                    >
                      Annulla split
                    </Button>
                  )}
                </div>
              </div>

              {payPrepareOpen && (
                <OffCanvas widthClass="max-w-md" onClose={() => setPayPrepareOpen(false)}>
                  <div className="shrink-0 border-b border-[hsl(var(--pg-border))] px-5 py-4">
                    <h3 className="text-lg font-semibold">Prepara pagamento</h3>
                    <p className="text-sm text-[hsl(var(--pg-muted-foreground))]">
                      {bill.tableLabel} · € {bill.total.toFixed(2)}
                    </p>
                  </div>
                  <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
                    <section className="space-y-2">
                      <p className="text-xs font-semibold uppercase tracking-wide text-[hsl(var(--pg-muted-foreground))]">
                        Sconti
                      </p>
                      <DiscountPresetsBar
                        presets={discountPresets}
                        hasDiscounts={hasBillDiscounts}
                        loading={loading}
                        onApply={(preset) => handlePresetClick(preset)}
                        onClear={() => void clearDiscountPresets()}
                      />
                      <Button
                        variant="outline"
                        className="min-h-11 w-full"
                        disabled={loading || isCounterOrderSelected || bill.lines.length === 0}
                        onClick={() => {
                          setTableDiscountError("");
                          setShowTableDiscount(true);
                        }}
                      >
                        Sconto libero (%, € o coperti)
                      </Button>
                      {discountPresets.length === 0 && !hasBillDiscounts && (
                        <p className="text-sm text-[hsl(var(--pg-muted-foreground))]">
                          Nessuno sconto preset. Usa «Sconto» sulle singole righe.
                        </p>
                      )}
                    </section>

                    <section className="space-y-2 border-t border-[hsl(var(--pg-border))] pt-4">
                      <p className="text-xs font-semibold uppercase tracking-wide text-[hsl(var(--pg-muted-foreground))]">
                        Split romano
                      </p>
                      <div className="flex gap-2">
                        <input
                          type="number"
                          min={2}
                          max={20}
                          value={romanShares}
                          onChange={(e) => setRomanShares(e.target.value)}
                          className="min-h-12 w-16 rounded-xl border border-[hsl(var(--pg-border))] px-2 text-center text-base"
                          aria-label="Quote split romano"
                        />
                        <Button
                          className="min-h-12 flex-1"
                          variant="outline"
                          disabled={loading}
                          onClick={() => {
                            setPayPrepareOpen(false);
                            setConfirmRomanSplit(true);
                          }}
                        >
                          Split romano
                        </Button>
                      </div>
                    </section>

                    <section className="space-y-2 border-t border-[hsl(var(--pg-border))] pt-4">
                      <p className="text-xs font-semibold uppercase tracking-wide text-[hsl(var(--pg-muted-foreground))]">
                        Split analitico
                      </p>
                      <AnalyticSplitPanel
                        bill={bill}
                        onUpdated={() => {
                          setPayPrepareOpen(false);
                          selectedTable && void loadBill(selectedTable.id);
                        }}
                        onPayCheck={(checkId) => {
                          setPayPrepareOpen(false);
                          openPayment(undefined, checkId);
                        }}
                        onRomanRest={(shares) => void handleStartRomanRest(shares)}
                      />
                    </section>
                  </div>
                  <div className={offCanvasFooterClass}>
                    <Button
                      variant="outline"
                      className="min-h-12 flex-1"
                      onClick={() => setPayPrepareOpen(false)}
                    >
                      Annulla
                    </Button>
                    <Button
                      className="min-h-12 flex-1"
                      disabled={loading || bill.lines.length === 0}
                      onClick={() => {
                        setPayPrepareOpen(false);
                        openPayment(paymentRequestId);
                      }}
                    >
                      Continua a pagare
                    </Button>
                  </div>
                </OffCanvas>
              )}

              {contoMoreOpen && (
                <OffCanvas widthClass="max-w-md" onClose={() => setContoMoreOpen(false)}>
                  <div className="shrink-0 border-b border-[hsl(var(--pg-border))] px-5 py-4">
                    <h3 className="text-lg font-semibold">Azioni conto</h3>
                    <p className="text-sm text-[hsl(var(--pg-muted-foreground))]">
                      {bill.tableLabel}
                    </p>
                  </div>
                  <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-5">
                    {hasActiveSplitUi && (
                      <Button
                        className="min-h-12 w-full text-base"
                        variant="outline"
                        disabled={loading || splitAlreadyPaid}
                        onClick={() => {
                          setContoMoreOpen(false);
                          setConfirmCancelSplit(true);
                        }}
                      >
                        Annulla split
                      </Button>
                    )}
                    <Button
                      className="min-h-12 w-full text-base"
                      variant="outline"
                      disabled={
                        loading ||
                        bill.lines.length === 0 ||
                        selectedTable.status === "SPLIT_IN_PROGRESS" ||
                        isCounterOrderSelected
                      }
                      onClick={() => {
                        setContoMoreOpen(false);
                        setShowTransferModal(true);
                      }}
                    >
                      Sposta / unisci tavoli
                    </Button>
                    <Button
                      className="min-h-12 w-full text-base"
                      variant="outline"
                      disabled={loading || bill.lines.length === 0}
                      onClick={() => {
                        setContoMoreOpen(false);
                        void handleReprintComanda();
                      }}
                    >
                      Ristampa comanda (copia cassa)
                    </Button>
                    <Button
                      className="min-h-12 w-full text-base"
                      variant="danger"
                      disabled={loading || isCounterOrderSelected || selectedTable.status === "FREE"}
                      onClick={() => {
                        setContoMoreOpen(false);
                        setCloseTableError("");
                        setCloseTableStep("confirm");
                      }}
                    >
                      Chiudi tavolo senza incasso
                    </Button>
                    <Button
                      variant="ghost"
                      className="min-h-12 w-full"
                      onClick={() => {
                        setContoMoreOpen(false);
                        setConfirmClosePanel(true);
                      }}
                    >
                      Chiudi pannello
                    </Button>
                  </div>
                  <div className={offCanvasFooterClass}>
                    <Button
                      variant="outline"
                      className="min-h-12 w-full"
                      onClick={() => setContoMoreOpen(false)}
                    >
                      Chiudi
                    </Button>
                  </div>
                </OffCanvas>
              )}
            </>
          ) : selectedTable ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
              <p className="text-sm text-[hsl(var(--pg-muted-foreground))]">Caricamento conto…</p>
              {canComanda && (
                <Button
                  className="h-12 w-full max-w-xs"
                  disabled={lockPending === selectedTable.id}
                  onClick={() => void enterComanda()}
                >
                  + Aggiungi articoli
                </Button>
              )}
            </div>
          ) : !showCounterOrders ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
              <p className="text-base font-medium text-[hsl(var(--pg-foreground))]">
                Nessun tavolo selezionato
              </p>
              <p className="max-w-xs text-sm text-[hsl(var(--pg-muted-foreground))]">
                Tocca un tavolo sulla mappa per aprire il conto, incassare o gestire la comanda.
              </p>
            </div>
          ) : null}
        </aside>
        )}
        </>
        )}
      </div>
      </div>

      {pendingUnlockTable && (
        <PinModal
          title={`Sblocca tavolo ${pendingUnlockTable.label}`}
          onComplete={handleUnlockPin}
          onCancel={() => {
            setPendingUnlockTable(null);
            setPinModalError("");
          }}
          error={pinModalError}
        />
      )}

      {discountLine && (
        <DiscountModal
          lineName={discountLine.name}
          maxPercent={maxDiscount}
          pinThreshold={pinDiscountThreshold}
          presets={discountPresets}
          onApply={(percent, pin) => void handleDiscountApply(percent, pin)}
          onCancel={() => {
            setDiscountLine(null);
            setDiscountError("");
          }}
          error={discountError}
        />
      )}

      {showTableDiscount && bill && (
        <TableDiscountModal
          total={bill.total}
          maxPercent={maxDiscount}
          pinThreshold={pinDiscountThreshold}
          coverWaived={Boolean(bill.coverWaived)}
          coverTotal={bill.lines
            .filter((l) => l.id.startsWith("__cover_charge__"))
            .reduce((sum, l) => sum + l.lineTotal, 0)}
          currentAmount={bill.discountAmount}
          error={tableDiscountError}
          onApply={(req) => void handleTableDiscount(req)}
          onCancel={() => {
            setShowTableDiscount(false);
            setTableDiscountError("");
          }}
        />
      )}

      {pendingPreset && (
        <PinModal
          title={`PIN manager — ${pendingPreset.label} (${pendingPreset.percent}%)`}
          onComplete={(pin) => void applyDiscountPreset(pendingPreset, pin)}
          onCancel={() => {
            setPendingPreset(null);
            setPresetPinError("");
          }}
          error={presetPinError}
        />
      )}

      {pendingVerify && (
        <PendingReceiptModal
          pending={pendingVerify}
          busy={loading}
          error={pendingVerifyError}
          onResolve={(outcome, pin, rtNumber) => void resolvePendingReceipt(outcome, pin, rtNumber)}
          onClose={() => setPendingVerify(null)}
        />
      )}

      {confirmLogout && (
        <ConfirmModal
          title="Uscire dalla cassa?"
          message="La sessione operatore verrà chiusa."
          confirmLabel="Esci"
          onConfirm={() => {
            setConfirmLogout(false);
            void edgeApi("/api/staff/logout", { method: "POST", body: "{}" }).catch(() => {});
            setOperatorToken(null);
            setOperator(null);
          }}
          onCancel={() => setConfirmLogout(false)}
        />
      )}

      {confirmPrebill && (
        <ConfirmModal
          title="Stampare il preconto?"
          message="Verrà emesso un documento non fiscale."
          confirmLabel="Stampa"
          onConfirm={() => {
            setConfirmPrebill(false);
            void handlePrebill();
          }}
          onCancel={() => setConfirmPrebill(false)}
        />
      )}

      {confirmRomanSplit && (
        <ConfirmModal
          title="Avviare split romano?"
          message={`Dividere il conto in ${romanShares} quote uguali.`}
          confirmLabel="Conferma"
          onConfirm={() => {
            setConfirmRomanSplit(false);
            void handleStartRomanSplit();
          }}
          onCancel={() => setConfirmRomanSplit(false)}
        />
      )}

      {confirmCancelSplit && (
        <ConfirmModal
          title="Annullare lo split?"
          message="Il conto torna intero. Potrai pagare tutto insieme o scegliere di nuovo lo split."
          confirmLabel="Annulla split"
          variant="danger"
          onConfirm={() => {
            setConfirmCancelSplit(false);
            void handleCancelSplit();
          }}
          onCancel={() => setConfirmCancelSplit(false)}
        />
      )}

      {confirmClosure && (
        <ConfirmModal
          title="Avviare chiusura giornaliera?"
          message={
            cashStatus?.open
              ? "Chiudi prima la cassa (pulsante in alto), poi verifica che non ci siano tavoli aperti o pagamenti in attesa."
              : "Procedura irreversibile: verifica tavoli aperti e pagamenti in attesa."
          }
          confirmLabel="Procedi"
          variant="danger"
          onConfirm={() => {
            setConfirmClosure(false);
            setShowClosureWizard(true);
          }}
          onCancel={() => setConfirmClosure(false)}
        />
      )}

      {closeTableStep === "confirm" && selectedTable && (
        <ConfirmModal
          title={`Chiudere ${selectedTable.label} senza incasso?`}
          message={
            bill && bill.lines.some((l) => !l.id.startsWith("__cover_charge__"))
              ? "I piatti già inviati verranno stornati e il ticket di annullo uscirà nei reparti. Coperti e conto vengono azzerati e il tavolo torna libero. Serve il PIN del responsabile."
              : "Il tavolo torna libero e i coperti vengono azzerati. Serve il PIN del responsabile."
          }
          confirmLabel="Continua"
          variant="danger"
          onConfirm={() => setCloseTableStep("pin")}
          onCancel={() => setCloseTableStep(null)}
        />
      )}

      {closeTableStep === "pin" && selectedTable && (
        <PinModal
          title={`PIN responsabile — chiudi ${selectedTable.label}`}
          onComplete={(pin) => void handleCloseTableWithoutPayment(pin)}
          onCancel={() => {
            setCloseTableStep(null);
            setCloseTableError("");
          }}
          error={closeTableError}
        />
      )}

      {confirmClosePanel && (
        <ConfirmModal
          title="Chiudere il pannello conto?"
          message="Il tavolo resta nello stato attuale."
          confirmLabel="Chiudi"
          onConfirm={() => {
            setConfirmClosePanel(false);
            setSelectedTable(null);
          }}
          onCancel={() => setConfirmClosePanel(false)}
        />
      )}

      {showProfileModal && operator && (
        <OffCanvas
          widthClass="max-w-md"
          onClose={() => {
            setShowProfileModal(false);
            setProfilePin("");
            setProfilePinConfirm("");
            setProfilePinError("");
          }}
        >
            <div className="flex shrink-0 items-center justify-between border-b border-[hsl(var(--pg-border))] px-5 py-4">
              <h2 className="text-base font-semibold">Profilo</h2>
              <button
                type="button"
                className="min-h-10 rounded px-2 py-1 text-sm text-[hsl(var(--pg-muted-foreground))] hover:bg-[hsl(var(--pg-muted))]/50"
                onClick={() => {
                  setShowProfileModal(false);
                  setProfilePin("");
                  setProfilePinConfirm("");
                  setProfilePinError("");
                }}
                aria-label="Chiudi"
              >
                ✕
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
              <div className="rounded-lg border border-[hsl(var(--pg-border))] bg-[hsl(var(--pg-muted))]/20 p-4">
                <div className="flex items-center gap-3">
                  <div className="flex h-11 w-11 items-center justify-center rounded-full bg-[hsl(var(--pg-primary))]/15 text-sm font-bold text-[hsl(var(--pg-primary))]">
                    {operatorInitials}
                  </div>
                  <div>
                    <p className="text-base font-semibold leading-tight">
                      {operator.firstName} {operator.lastName}
                    </p>
                    <p className="text-sm text-[hsl(var(--pg-muted-foreground))]">{operatorRoleLabel}</p>
                  </div>
                </div>
                <div className="mt-3 grid gap-2 text-sm">
                  {locationName && (
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-[hsl(var(--pg-muted-foreground))]">Sede</span>
                      <strong className="text-right">{locationName}</strong>
                    </div>
                  )}
                </div>
              </div>

              <div className="space-y-2">
                <p className="text-sm font-medium">Tema</p>
                <div className="inline-flex rounded-lg border border-[hsl(var(--pg-border))] p-1">
                  <button
                    type="button"
                    className={`min-h-10 rounded-md px-3 text-sm ${
                      theme === "light"
                        ? "bg-[hsl(var(--pg-primary))] text-[hsl(var(--pg-primary-foreground))]"
                        : "text-[hsl(var(--pg-muted-foreground))]"
                    }`}
                    onClick={() => setTheme("light")}
                  >
                    Chiaro
                  </button>
                  <button
                    type="button"
                    className={`min-h-10 rounded-md px-3 text-sm ${
                      theme === "dark"
                        ? "bg-[hsl(var(--pg-primary))] text-[hsl(var(--pg-primary-foreground))]"
                        : "text-[hsl(var(--pg-muted-foreground))]"
                    }`}
                    onClick={() => setTheme("dark")}
                  >
                    Scuro
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                <p className="text-sm font-medium">Modifica codice di sblocco</p>
                <input
                  className="min-h-12 w-full rounded-xl border border-[hsl(var(--pg-border))] bg-transparent px-3 py-2 text-base"
                  placeholder="Nuovo PIN (4 cifre)"
                  pattern="[0-9]{4}"
                  maxLength={4}
                  value={profilePin}
                  onChange={(e) => {
                    setProfilePin(e.target.value);
                    setProfilePinError("");
                  }}
                />
                <input
                  className="min-h-12 w-full rounded-xl border border-[hsl(var(--pg-border))] bg-transparent px-3 py-2 text-base"
                  placeholder="Conferma PIN"
                  pattern="[0-9]{4}"
                  maxLength={4}
                  value={profilePinConfirm}
                  onChange={(e) => {
                    setProfilePinConfirm(e.target.value);
                    setProfilePinError("");
                  }}
                />
                {profilePinError && <p className="text-sm text-red-600">{profilePinError}</p>}
              </div>
            </div>

            <div className={offCanvasFooterClass}>
              <Button
                variant="outline"
                className="min-h-12 flex-1"
                onClick={() => {
                  setShowProfileModal(false);
                  setProfilePin("");
                  setProfilePinConfirm("");
                  setProfilePinError("");
                }}
              >
                Chiudi
              </Button>
              <Button
                className="min-h-12 flex-1"
                onClick={() => void handleProfilePinReset()}
                disabled={profileSaving}
              >
                {profileSaving ? "Salvataggio..." : "Salva PIN"}
              </Button>
            </div>
        </OffCanvas>
      )}

      {showClosureWizard && operator && (
        <ClosureWizard
          operatorId={operator.id}
          operatorName={`${operator.firstName} ${operator.lastName}`}
          onClose={() => {
            setShowClosureWizard(false);
            loadTables();
          }}
          onCloseCash={canOperateCash && cashStatus?.open ? () => setShowCashClose(true) : undefined}
        />
      )}

      {showInternalClosureWizard && operator && (
        <InternalClosureWizard
          operatorId={operator.id}
          operatorName={`${operator.firstName} ${operator.lastName}`}
          onClose={() => setShowInternalClosureWizard(false)}
        />
      )}

      {pendingGuestsTable && (
        <GuestsModal
          primaryTable={pendingGuestsTable}
          tables={tables}
          confirmLabel="Apri tavolo"
          loading={guestsModalLoading}
          error={guestsModalError}
          onConfirm={(payload) => void openTableWithGuests(pendingGuestsTable, payload)}
          onCancel={() => {
            setPendingGuestsTable(null);
            setGuestsModalError("");
          }}
        />
      )}

      {showEditGuestsModal && selectedTable && (
        <GuestsModal
          primaryTable={selectedTable}
          tables={tables}
          initialGuests={selectedTable.guests ?? 1}
          confirmLabel="Salva coperti"
          loading={guestsModalLoading}
          error={guestsModalError}
          onConfirm={(payload) => void saveTableGuests(payload)}
          onCancel={() => {
            setShowEditGuestsModal(false);
            setGuestsModalError("");
          }}
        />
      )}

      {showClosureHistory && <ClosureHistoryModal onClose={() => setShowClosureHistory(false)} />}

      {showDocumentList && operator && (
        <DocumentListModal operatorId={operator.id} onClose={() => setShowDocumentList(false)} />
      )}
      {showPrintQueue && (
        <PrintQueuePanel onClose={() => setShowPrintQueue(false)} />
      )}
      {showNetwork && (
        <NetworkStatusPanel
          onClose={() => setShowNetwork(false)}
          onOpenPrintQueue={() => {
            setShowNetwork(false);
            setShowPrintQueue(true);
          }}
        />
      )}

      

      {showCashOpen && cashStatus && (
        <CashOpenModal
          suggestedService={cashStatus.suggestedService}
          suggestedOpeningFund={cashStatus.suggestedOpeningFund}
          usedServicesToday={cashStatus.usedServicesToday ?? []}
          onClose={() => setShowCashOpen(false)}
          onOpened={() => {
            setShowCashOpen(false);
            loadCashStatus();
            setMessage("Cassa aperta");
          }}
        />
      )}

      {showCashMovements && cashStatus?.session && (
        <CashMovementModal
          sessionId={cashStatus.session.id}
          onClose={() => setShowCashMovements(false)}
        />
      )}

      {showCashClose && cashStatus?.session && (
        <CashCloseWizard
          sessionId={cashStatus.session.id}
          onClose={() => {
            setShowCashClose(false);
            loadCashStatus();
          }}
          onClosed={() => loadCashStatus()}
        />
      )}

      {showOperatorShifts && operator && (
        <OperatorShiftsPanel operator={operator} onClose={() => setShowOperatorShifts(false)} />
      )}

      {showTransferModal && selectedTable && operator && bill && (
        <TableTransferModal
          sourceTable={selectedTable}
          operator={operator}
          billLines={bill.lines.filter((l) => !l.id.startsWith("__cover_charge__"))}
          tables={tables}
          rooms={rooms}
          connected={connected}
          onClose={() => setShowTransferModal(false)}
          onSuccess={(msg) => {
            setMessage(msg);
            setShowTransferModal(false);
            loadTables();
            void loadBill(selectedTable.id);
          }}
        />
      )}

      {paymentResult && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-sm rounded-2xl bg-[hsl(var(--pg-background))] p-8 text-center shadow-xl">
            {paymentResult.change != null && paymentResult.change > 0 ? (
              <>
                <p className="text-sm text-[hsl(var(--pg-muted-foreground))]">RESTO</p>
                <p className="mb-4 font-bold tabular-nums text-[36pt]">
                  € {paymentResult.change.toFixed(2).replace(".", ",")}
                </p>
              </>
            ) : (
              <p className="mb-4 text-lg font-bold">Pagamento registrato</p>
            )}
            {paymentResult.receiptId && (
              <p className="mb-4 text-xs text-[hsl(var(--pg-muted-foreground))]">
                {paymentResult.documentType === "INVOICE" ? (
                  <>
                    FATTURA ALLEGATA · Scontrino {paymentResult.receiptId}
                    {paymentResult.invoiceNumber && (
                      <> · Fattura mock n. {paymentResult.invoiceNumber}</>
                    )}
                  </>
                ) : (
                  <>Scontrino {paymentResult.receiptId}</>
                )}
                {paymentResult.paidShares != null && paymentResult.totalShares != null && (
                  <> · Quota {paymentResult.paidShares}/{paymentResult.totalShares}</>
                )}
              </p>
            )}
            {paymentResult.documentType === "INVOICE" && (
              <p className="mb-4 text-xs text-amber-700">
                Verifica file in <code>tmp/prints/</code> (JSON + XML) e Cloud Admin → Fatture.
              </p>
            )}
            <Button className="w-full" onClick={() => setPaymentResult(null)}>
              OK
            </Button>
          </div>
        </div>
      )}

    </div>
  );
}
