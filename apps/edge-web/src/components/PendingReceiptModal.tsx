import { Button } from "@pizzaguys/ui";
import { useState } from "react";
import { OffCanvas, offCanvasFooterClass } from "./OffCanvas";

export interface PendingReceiptInfo {
  id: string;
  tableId: string;
  tableLabel?: string;
  amount: number;
  rtRef: string;
}

/**
 * L'RT non ha risposto: lo scontrino potrebbe essere uscito. Un responsabile controlla l'RT e
 * indica l'esito; solo dopo si può incassare di nuovo (niente doppio scontrino).
 */
export function PendingReceiptModal({
  pending,
  busy,
  error,
  onResolve,
  onClose,
}: {
  pending: PendingReceiptInfo;
  busy: boolean;
  error?: string;
  onResolve: (outcome: "ISSUED" | "NOT_ISSUED", pin: string, rtDocumentNumber: string) => void;
  onClose: () => void;
}) {
  const [pin, setPin] = useState("");
  const [rtNumber, setRtNumber] = useState("");
  const pinOk = /^[0-9]{4}$/.test(pin);
  const field = "mt-1 h-11 w-full rounded-md border border-[hsl(var(--pg-border))] bg-transparent px-3 text-base";

  return (
    <OffCanvas widthClass="max-w-sm" zClass="z-[60]" onClose={onClose}>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
        <h2 className="text-lg font-bold">Incasso da verificare</h2>
        <p className="text-sm">
          L'RT non ha risposto{pending.tableLabel ? ` (tavolo ${pending.tableLabel})` : ""}: lo scontrino da{" "}
          <strong>€ {pending.amount.toFixed(2)}</strong> potrebbe essere già uscito.{" "}
          <strong>Non incassare di nuovo</strong> prima di aver controllato l'ultimo documento sull'RT.
        </p>
        <label className="block text-sm font-medium">
          N. documento letto sull'RT (se uscito)
          <input className={field} value={rtNumber} onChange={(e) => setRtNumber(e.target.value)} inputMode="numeric" />
        </label>
        <label className="block text-sm font-medium">
          PIN responsabile
          <input
            className={field}
            type="password"
            inputMode="numeric"
            maxLength={4}
            value={pin}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
          />
        </label>
        {error && <p className="text-sm font-medium text-red-600">{error}</p>}
      </div>
      <div className={`${offCanvasFooterClass} flex-col`}>
        <Button
          className="min-h-12 w-full"
          disabled={!pinOk || busy}
          onClick={() => onResolve("ISSUED", pin, rtNumber.trim())}
        >
          Scontrino USCITO: completa l'incasso
        </Button>
        <Button
          variant="danger"
          className="min-h-12 w-full"
          disabled={!pinOk || busy}
          onClick={() => onResolve("NOT_ISSUED", pin, "")}
        >
          Scontrino NON uscito: riprova
        </Button>
        <Button variant="outline" className="min-h-12 w-full" onClick={onClose}>
          Chiudi (resta da verificare)
        </Button>
      </div>
    </OffCanvas>
  );
}
