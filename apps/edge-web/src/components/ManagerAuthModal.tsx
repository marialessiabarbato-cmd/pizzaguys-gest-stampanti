import { Button } from "@pizzaguys/ui";
import { useState } from "react";
import { OffCanvas, offCanvasFooterClass } from "./OffCanvas";

export interface ManagerAuthValues {
  pin: string;
  reason: string;
  rtNumber: string;
}

/**
 * Conferma protetta da PIN di un responsabile, con motivo e (opzionale) numero del documento
 * letto/emesso sull'RT. Usata per annullare documenti e per risolvere gli incassi da verificare.
 */
export function ManagerAuthModal({
  title,
  message,
  confirmLabel,
  askReason = true,
  rtNumberLabel,
  rtNumberRequired = false,
  busy = false,
  error,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: string;
  confirmLabel: string;
  askReason?: boolean;
  /** Se presente mostra il campo per il numero del documento RT. */
  rtNumberLabel?: string;
  rtNumberRequired?: boolean;
  busy?: boolean;
  error?: string;
  onConfirm: (values: ManagerAuthValues) => void;
  onCancel: () => void;
}) {
  const [pin, setPin] = useState("");
  const [reason, setReason] = useState("");
  const [rtNumber, setRtNumber] = useState("");

  const ready =
    /^[0-9]{4}$/.test(pin) &&
    (!askReason || reason.trim().length >= 3) &&
    (!rtNumberRequired || rtNumber.trim().length > 0);

  const field = "mt-1 h-11 w-full rounded-md border border-[hsl(var(--pg-border))] bg-transparent px-3 text-base";

  return (
    <OffCanvas widthClass="max-w-sm" zClass="z-[60]" onClose={onCancel}>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
        <h2 className="text-lg font-bold">{title}</h2>
        <p className="text-sm text-[hsl(var(--pg-muted-foreground))]">{message}</p>
        {askReason && (
          <label className="block text-sm font-medium">
            Motivo
            <input
              className={field}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="es. doppio scontrino"
              autoFocus
            />
          </label>
        )}
        {rtNumberLabel && (
          <label className="block text-sm font-medium">
            {rtNumberLabel}
            <input
              className={field}
              value={rtNumber}
              onChange={(e) => setRtNumber(e.target.value)}
              inputMode="numeric"
            />
          </label>
        )}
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
      <div className={offCanvasFooterClass}>
        <Button variant="outline" className="min-h-12 flex-1" onClick={onCancel}>
          Annulla
        </Button>
        <Button
          className="min-h-12 flex-1"
          variant="danger"
          disabled={!ready || busy}
          onClick={() => onConfirm({ pin, reason: reason.trim(), rtNumber: rtNumber.trim() })}
        >
          {confirmLabel}
        </Button>
      </div>
    </OffCanvas>
  );
}
