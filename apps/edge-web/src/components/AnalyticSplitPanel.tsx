import { Button } from "@pizzaguys/ui";
import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { edgeApi } from "../lib/api";

interface BillLine {
  id: string;
  name: string;
  quantity: number;
  lineTotal: number;
  /** Già incassata con un conto pagato: non si sposta più. */
  paid?: boolean;
}

interface AnalyticCheck {
  id: string;
  label: string;
  lineIds: string[];
  total: number;
  paid: boolean;
}

interface TableBill {
  tableId: string;
  tableLabel?: string;
  lines: BillLine[];
  paidLines?: BillLine[];
  total?: number;
  analyticSplit?: {
    checks: AnalyticCheck[];
    unassignedLineIds: string[];
    allAssigned: boolean;
    hasPayments?: boolean;
    paidTotal?: number;
  };
}

/** Riga selezionabile con una casella ben visibile: si tocca per sceglierla, senza trascinare. */
function SelectableLine({
  line,
  selected,
  onToggle,
}: {
  line: BillLine;
  selected: boolean;
  onToggle: (lineId: string) => void;
}) {
  return (
    <button
      type="button"
      disabled={line.paid === true}
      onClick={() => onToggle(line.id)}
      aria-pressed={selected}
      className={`mb-2 flex min-h-14 w-full items-center gap-3 rounded-lg border p-3 text-left text-base ${
        selected
          ? "border-[hsl(var(--pg-primary))] bg-[hsl(var(--pg-primary))]/10 ring-2 ring-[hsl(var(--pg-primary))]"
          : "border-[hsl(var(--pg-border))] bg-[hsl(var(--pg-background))]"
      } ${line.paid ? "opacity-60" : ""}`}
    >
      <span
        aria-hidden
        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded border-2 text-base font-bold ${
          selected
            ? "border-[hsl(var(--pg-primary))] bg-[hsl(var(--pg-primary))] text-white"
            : "border-[hsl(var(--pg-border))]"
        }`}
      >
        {selected ? "✓" : ""}
      </span>
      <span className="min-w-0 flex-1 font-medium">
        {line.quantity}× {line.name}
      </span>
      <span className="shrink-0 tabular-nums text-[hsl(var(--pg-muted-foreground))]">
        € {line.lineTotal.toFixed(2)}
      </span>
    </button>
  );
}

function Column({
  title,
  lines,
  total,
  paid,
  onPay,
  selectedIds,
  onToggleLine,
  onToggleAll,
  onMoveHere,
  saving,
}: {
  title: string;
  lines: BillLine[];
  total?: number;
  paid?: boolean;
  onPay?: () => void;
  selectedIds: Set<string>;
  onToggleLine: (lineId: string) => void;
  /** Seleziona (o deseleziona) tutte le righe della colonna. */
  onToggleAll?: () => void;
  /** Sposta qui le righe selezionate. */
  onMoveHere?: () => void;
  saving?: boolean;
}) {
  const allSelected = lines.length > 0 && lines.every((l) => selectedIds.has(l.id));

  return (
    <div className="flex min-h-0 min-w-0 flex-col rounded-lg border-2 border-[hsl(var(--pg-border))] p-3">
      <div className="mb-2 flex items-center justify-between gap-1">
        <h3 className="text-sm font-bold uppercase">{title}</h3>
        {total != null && <span className="text-base font-semibold tabular-nums">€ {total.toFixed(2)}</span>}
      </div>
      {onMoveHere && (
        <Button className="mb-2 min-h-12 w-full text-base" disabled={saving} onClick={onMoveHere}>
          Sposta qui ({selectedIds.size})
        </Button>
      )}
      {onToggleAll && lines.length > 0 && !paid && (
        <button
          type="button"
          onClick={onToggleAll}
          className="mb-2 self-start text-sm font-medium text-[hsl(var(--pg-primary))] underline"
        >
          {allSelected ? "Deseleziona tutte" : "Seleziona tutte"}
        </button>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {lines.map((line) => (
          <SelectableLine
            key={line.id}
            line={line}
            selected={selectedIds.has(line.id)}
            onToggle={onToggleLine}
          />
        ))}
        {lines.length === 0 && (
          <p className="py-4 text-center text-sm text-[hsl(var(--pg-muted-foreground))]">Nessuna riga</p>
        )}
      </div>
      {onPay && !paid && lines.length > 0 && (
        <Button className="mt-2 h-12 w-full text-base" onClick={onPay}>
          Paga
        </Button>
      )}
      {paid && <p className="mt-2 text-center text-sm text-green-600">Pagato ✓</p>}
    </div>
  );
}

function SplitBoard({
  bill,
  onUpdated,
  onPayCheck,
  onPayRest,
  onRomanRest,
  onStarted,
}: {
  /** Chiamata dopo aver avviato lo split (la vista grande si apre da sola). */
  onStarted?: () => void;
  bill: TableBill;
  onUpdated: () => void;
  onPayCheck: (checkId: string, amount: number) => void;
  /** Paga tutto quello che resta (righe non assegnate e conti non pagati). */
  onPayRest?: () => void;
  /** Divide il resto in N quote uguali (chi ha già pagato il suo non ne fa parte). */
  onRomanRest?: (shares: number) => void;
}) {
  const remainingCovers = bill.lines.filter((l) => l.id.startsWith("__cover_charge__")).length;
  const [restSharesInput, setRestSharesInput] = useState(String(Math.max(2, remainingCovers)));
  /** Righe scelte con la casella: si spostano tutte insieme con «Sposta qui» sul conto di destinazione. */
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [checkCountInput, setCheckCountInput] = useState("2");

  const lineMap = useMemo(
    () => new Map([...(bill.paidLines ?? []), ...bill.lines].map((l) => [l.id, l])),
    [bill.lines, bill.paidLines],
  );
  const split = bill.analyticSplit;

  const columns = useMemo(() => {
    if (!split) return null;
    const unassigned = split.unassignedLineIds
      .map((id) => lineMap.get(id))
      .filter((l): l is BillLine => l != null);
    const checks = split.checks.map((c) => ({
      ...c,
      lines: c.lineIds.map((id) => lineMap.get(id)).filter((l): l is BillLine => l != null),
    }));
    return { unassigned, checks };
  }, [split, lineMap]);

  const saveAssignments = async (checks: Array<{ id: string; label: string; lineIds: string[] }>) => {
    setSaving(true);
    try {
      const result = await edgeApi<{ bill: TableBill }>(
        `/api/pos/tables/${bill.tableId}/split/analytic`,
        { method: "POST", body: JSON.stringify({ checks }) },
      );
      onUpdated();
    } finally {
      setSaving(false);
    }
  };

  /** Sposta righe in un conto (o in "unassigned"); i conti già pagati non si toccano. */
  const moveLines = (lineIds: string[], targetId: string) => {
    if (!split || lineIds.length === 0) return;
    const target = split.checks.find((c) => c.id === targetId);
    if (targetId !== "unassigned" && (!target || target.paid)) return;
    const moving = new Set(lineIds);
    const checks = split.checks.map((c) => ({
      id: c.id,
      label: c.label,
      lineIds: c.paid ? c.lineIds : c.lineIds.filter((id) => !moving.has(id)),
    }));
    if (targetId !== "unassigned") {
      checks.find((c) => c.id === targetId)?.lineIds.push(...lineIds);
    }
    setSelected(new Set());
    void saveAssignments(checks);
  };

  const toggleLine = (lineId: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(lineId)) next.delete(lineId);
      else next.add(lineId);
      return next;
    });

  const toggleAll = (lines: BillLine[]) =>
    setSelected((prev) => {
      const next = new Set(prev);
      const all = lines.length > 0 && lines.every((l) => next.has(l.id));
      for (const l of lines) {
        if (all) next.delete(l.id);
        else next.add(l.id);
      }
      return next;
    });

  const unassignedCovers = (columns?.unassigned ?? []).filter((l) => l.id.startsWith("__cover_charge__"));
  const openChecks = split ? split.checks.filter((c) => !c.paid) : [];

  /** Un coperto per conto, a rotazione: chi ha i coperti non assegnati li distribuisce in un colpo. */
  const distributeCovers = () => {
    if (!split || unassignedCovers.length === 0 || openChecks.length === 0) return;
    const checks = split.checks.map((c) => ({ id: c.id, label: c.label, lineIds: [...c.lineIds], paid: c.paid }));
    const targets = checks.filter((c) => !c.paid);
    unassignedCovers.forEach((l, i) => targets[i % targets.length]?.lineIds.push(l.id));
    setSelected(new Set());
    void saveAssignments(checks.map(({ id, label, lineIds }) => ({ id, label, lineIds })));
  };

  const startSplit = async (checkCount: number) => {
    setSaving(true);
    try {
      const result = await edgeApi<{ bill: TableBill }>(
        `/api/pos/tables/${bill.tableId}/split/analytic`,
        { method: "POST", body: JSON.stringify({ checkCount }) },
      );
      onUpdated();
      onStarted?.();
    } finally {
      setSaving(false);
    }
  };

  if (!split) {
    const checkCount = Number.parseInt(checkCountInput, 10);
    const checkCountValid = Number.isInteger(checkCount) && checkCount >= 2 && checkCount <= 20;
    return (
      <div className="space-y-2">
        <p className="text-sm text-[hsl(var(--pg-muted-foreground))]">
          Dividi il conto assegnando le righe a più conti.
        </p>
        <div className="flex gap-2">
          <input
            type="number"
            min={2}
            max={20}
            value={checkCountInput}
            onChange={(e) => setCheckCountInput(e.target.value)}
            className="h-10 w-16 rounded-lg border border-[hsl(var(--pg-border))] px-2 text-center text-base"
            aria-label="Numero di conti"
          />
          <Button
            variant="outline"
            className="flex-1"
            disabled={saving || bill.lines.length === 0 || !checkCountValid}
            onClick={() => void startSplit(checkCount)}
          >
            Dividi in {checkCountValid ? checkCount : "—"} conti
          </Button>
        </div>
      </div>
    );
  }

  if (!columns) return null;

  return (
    <>
      <div className="flex h-full min-h-0 flex-col">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {selected.size > 0 ? (
          <>
            <span className="text-base font-semibold">
              {selected.size} {selected.size === 1 ? "riga selezionata" : "righe selezionate"}
            </span>
            <span className="text-sm text-[hsl(var(--pg-muted-foreground))]">
              → premi «Sposta qui» sul conto di destinazione
            </span>
            <Button variant="outline" className="min-h-10" onClick={() => setSelected(new Set())}>
              Annulla selezione
            </Button>
          </>
        ) : (
          <>
            {unassignedCovers.length > 0 && openChecks.length > 0 && (
              <Button variant="outline" className="min-h-10" disabled={saving} onClick={distributeCovers}>
                Distribuisci {unassignedCovers.length} {unassignedCovers.length === 1 ? "coperto" : "coperti"} ai conti
              </Button>
            )}
            <p className="text-sm text-[hsl(var(--pg-muted-foreground))]">
              Seleziona le righe che vuoi (anche più di una), poi premi «Sposta qui» sul conto.
            </p>
          </>
        )}
      </div>
      <div
        className="grid min-h-0 flex-1 gap-3 pb-2"
        style={{ gridTemplateColumns: `repeat(${columns.checks.length + 1}, minmax(180px, 1fr))` }}
      >
        <Column
          title="Non assegnato"
          lines={columns.unassigned}
          selectedIds={selected}
          onToggleLine={toggleLine}
          onToggleAll={() => toggleAll(columns.unassigned)}
          onMoveHere={selected.size > 0 ? () => moveLines([...selected], "unassigned") : undefined}
          saving={saving}
        />
        {columns.checks.map((check) => (
          <Column
            key={check.id}
            title={check.label}
            lines={check.lines}
            total={check.total}
            paid={check.paid}
            selectedIds={selected}
            onToggleLine={toggleLine}
            onToggleAll={check.paid ? undefined : () => toggleAll(check.lines)}
            onMoveHere={
              selected.size > 0 && !check.paid ? () => moveLines([...selected], check.id) : undefined
            }
            saving={saving}
            onPay={
              check.paid || check.lines.length === 0
                ? undefined
                : () => onPayCheck(check.id, check.total)
            }
          />
        ))}
      </div>
      {saving && (
        <p className="text-xs text-[hsl(var(--pg-muted-foreground))]">Salvataggio...</p>
      )}
      {split.checks.some((c) => c.paid) && bill.total != null && (
        <div className="mt-2 space-y-2 rounded-lg border border-[hsl(var(--pg-border))] p-3">
          <p className="text-sm font-semibold">
            Resto da pagare: € {bill.total.toFixed(2)}
            {bill.analyticSplit?.paidTotal != null && bill.analyticSplit.paidTotal > 0 && (
              <span className="ml-2 text-xs font-normal text-[hsl(var(--pg-muted-foreground))]">
                (già incassati € {bill.analyticSplit.paidTotal.toFixed(2)})
              </span>
            )}
          </p>
          <p className="text-xs text-[hsl(var(--pg-muted-foreground))]">
            Il tavolo resta aperto: chi è rimasto può ordinare e pagare dopo. Le nuove righe finiscono in
            «Non assegnato».
          </p>
          <div className="flex flex-wrap gap-2">
            {onPayRest && (
              <Button
                className="min-h-11 flex-1"
                disabled={saving || bill.total <= 0}
                onClick={onPayRest}
              >
                Paga il resto
              </Button>
            )}
            {onRomanRest && (
              <div className="flex flex-1 gap-2">
                <input
                  type="number"
                  min={2}
                  max={20}
                  value={restSharesInput}
                  onChange={(e) => setRestSharesInput(e.target.value)}
                  className="h-11 w-14 rounded-lg border border-[hsl(var(--pg-border))] px-2 text-center text-base"
                  aria-label="Persone che dividono il resto"
                />
                <Button
                  variant="outline"
                  className="min-h-11 flex-1"
                  disabled={saving || bill.total <= 0}
                  onClick={() => {
                    const shares = Number.parseInt(restSharesInput, 10);
                    if (Number.isInteger(shares) && shares >= 2) onRomanRest(shares);
                  }}
                >
                  Resto alla romana
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
      </div>
    </>
  );
}

/**
 * Sulla cassa lo spazio è poco: con uno split attivo qui resta un riepilogo e un pulsante che apre
 * la divisione dei conti a tutto schermo, con i conti affiancati e righe grandi.
 */
export function AnalyticSplitPanel(props: {
  bill: TableBill;
  onUpdated: () => void;
  onPayCheck: (checkId: string, amount: number) => void;
  onPayRest?: () => void;
  onRomanRest?: (shares: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const { bill } = props;
  const split = bill.analyticSplit;

  if (!split) return <SplitBoard {...props} onStarted={() => setOpen(true)} />;

  const unassigned = split.unassignedLineIds.length;
  const board = open
    ? createPortal(
        <div className="fixed inset-0 z-50 flex flex-col bg-[hsl(var(--pg-background))]">
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[hsl(var(--pg-border))] px-5 py-3">
            <div>
              <h2 className="text-lg font-semibold">Dividi il conto{bill.tableLabel ? ` · ${bill.tableLabel}` : ""}</h2>
              <p className="text-sm text-[hsl(var(--pg-muted-foreground))]">
                {unassigned > 0
                  ? `${unassigned} ${unassigned === 1 ? "riga" : "righe"} ancora da assegnare`
                  : "Tutte le righe sono assegnate"}
              </p>
            </div>
            <Button className="min-h-12 px-8 text-base" onClick={() => setOpen(false)}>
              Fatto
            </Button>
          </div>
          <div className="min-h-0 flex-1 p-4">
            <SplitBoard
              {...props}
              onPayCheck={(checkId, amount) => {
                setOpen(false);
                props.onPayCheck(checkId, amount);
              }}
              onPayRest={
                props.onPayRest
                  ? () => {
                      setOpen(false);
                      props.onPayRest?.();
                    }
                  : undefined
              }
              onRomanRest={
                props.onRomanRest
                  ? (shares) => {
                      setOpen(false);
                      props.onRomanRest?.(shares);
                    }
                  : undefined
              }
            />
          </div>
        </div>,
        document.body,
      )
    : null;

  return (
    <div className="space-y-3">
      <Button className="min-h-14 w-full text-base" onClick={() => setOpen(true)}>
        Dividi i conti
      </Button>
      <div className="space-y-1 rounded-lg border border-[hsl(var(--pg-border))] p-3 text-sm">
        {split.checks.map((c) => (
          <div key={c.id} className="flex items-center justify-between gap-2">
            <span>
              {c.label}
              {c.paid ? " · pagato ✓" : ""}
            </span>
            <span className="tabular-nums">
              {c.lineIds.length} {c.lineIds.length === 1 ? "riga" : "righe"} · € {c.total.toFixed(2)}
            </span>
          </div>
        ))}
        <div className="flex items-center justify-between gap-2 border-t border-[hsl(var(--pg-border))] pt-1 font-medium">
          <span>Non assegnato</span>
          <span className="tabular-nums">
            {unassigned} {unassigned === 1 ? "riga" : "righe"}
          </span>
        </div>
      </div>
      {board}
    </div>
  );
}
