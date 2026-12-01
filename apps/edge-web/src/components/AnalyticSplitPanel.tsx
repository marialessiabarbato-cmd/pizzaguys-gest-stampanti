import {
  DndContext,
  DragOverlay,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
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

function DraggableLine({
  line,
  selected,
  onToggle,
  large,
}: {
  line: BillLine;
  selected?: boolean;
  onToggle?: (lineId: string) => void;
  large?: boolean;
}) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: line.id,
    disabled: line.paid === true,
  });
  const style = transform
    ? { transform: CSS.Translate.toString(transform), opacity: isDragging ? 0.5 : 1 }
    : undefined;

  return (
    <div
      ref={setNodeRef}
      style={style}
      {...listeners}
      {...attributes}
      onClick={() => {
        if (!line.paid) onToggle?.(line.id);
      }}
      aria-pressed={selected ?? false}
      className={`mb-2 rounded border bg-[hsl(var(--pg-background))] ${
        large ? "min-h-14 p-3 text-base" : "p-2 text-sm"
      } ${
        selected
          ? "border-[hsl(var(--pg-primary))] ring-2 ring-[hsl(var(--pg-primary))]"
          : "border-[hsl(var(--pg-border))]"
      } ${line.paid ? "opacity-60" : "cursor-grab active:cursor-grabbing"}`}
    >
      <div className="font-medium">
        {line.quantity}× {line.name}
      </div>
      <div className="text-xs tabular-nums text-[hsl(var(--pg-muted-foreground))]">
        € {line.lineTotal.toFixed(2)}
      </div>
    </div>
  );
}

function DropColumn({
  id,
  title,
  lines,
  total,
  paid,
  onPay,
  selectedIds,
  onToggleLine,
  large,
}: {
  id: string;
  title: string;
  lines: BillLine[];
  total?: number;
  paid?: boolean;
  onPay?: () => void;
  selectedIds?: Set<string>;
  onToggleLine?: (lineId: string) => void;
  large?: boolean;
}) {
  const { setNodeRef, isOver } = useDroppable({ id });

  return (
    <div
      ref={setNodeRef}
      className={`flex flex-col rounded-lg border-2 ${
        large ? "min-h-0 min-w-0 p-3" : "min-h-[120px] min-w-[140px] flex-1 p-2"
      } ${
        isOver ? "border-[hsl(var(--pg-primary))] bg-[hsl(var(--pg-muted))]/40" : "border-[hsl(var(--pg-border))]"
      }`}
    >
      <div className="mb-2 flex items-center justify-between gap-1">
        <h3 className={large ? "text-sm font-bold uppercase" : "text-xs font-bold uppercase"}>{title}</h3>
        {total != null && (
          <span className={`${large ? "text-base font-semibold" : "text-xs font-medium"} tabular-nums`}>
            € {total.toFixed(2)}
          </span>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {lines.map((line) => (
          <DraggableLine
            key={line.id}
            line={line}
            selected={selectedIds?.has(line.id)}
            onToggle={onToggleLine}
            large={large}
          />
        ))}
        {lines.length === 0 && (
          <p className="text-center text-xs text-[hsl(var(--pg-muted-foreground))]">
            Trascina qui o tocca una riga
          </p>
        )}
      </div>
      {onPay && !paid && lines.length > 0 && (
        <Button className={`mt-2 w-full ${large ? "h-12 text-base" : "h-10 text-xs"}`} onClick={onPay}>
          Paga
        </Button>
      )}
      {paid && <p className="mt-2 text-center text-xs text-green-600">Pagato ✓</p>}
    </div>
  );
}

function SplitBoard({
  bill,
  onUpdated,
  onPayCheck,
  onPayRest,
  onRomanRest,
  large,
  onStarted,
}: {
  large?: boolean;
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
  const [activeId, setActiveId] = useState<string | null>(null);
  /** Righe toccate, da spostare in un conto con un solo tocco (alternativa al trascinamento). */
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [checkCountInput, setCheckCountInput] = useState("2");
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));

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

  const handleDragEnd = (event: DragEndEvent) => {
    setActiveId(null);
    if (!split || !event.over) return;

    const lineId = String(event.active.id);
    // Se la riga trascinata fa parte della selezione si spostano tutte le righe selezionate.
    const ids = selected.has(lineId) ? [...selected] : [lineId];
    moveLines(ids, String(event.over.id));
  };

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

  const activeLine = activeId ? lineMap.get(activeId) : undefined;

  return (
    <DndContext
      sensors={sensors}
      onDragStart={(e) => setActiveId(String(e.active.id))}
      onDragEnd={handleDragEnd}
    >
      <div className={large ? "flex h-full min-h-0 flex-col" : undefined}>
      {selected.size > 0 ? (
        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-[hsl(var(--pg-primary))] p-2">
          <span className="text-sm font-medium">
            {selected.size} {selected.size === 1 ? "riga" : "righe"} → sposta in:
          </span>
          {openChecks.map((c) => (
            <Button
              key={c.id}
              variant="outline"
              className="min-h-10"
              disabled={saving}
              onClick={() => moveLines([...selected], c.id)}
            >
              {c.label}
            </Button>
          ))}
          <Button
            variant="outline"
            className="min-h-10"
            disabled={saving}
            onClick={() => moveLines([...selected], "unassigned")}
          >
            Non assegnato
          </Button>
          <Button variant="outline" className="min-h-10" onClick={() => setSelected(new Set())}>
            Annulla
          </Button>
        </div>
      ) : (
        <div className="mb-2 flex flex-wrap items-center gap-2">
          {unassignedCovers.length > 0 && openChecks.length > 0 && (
            <Button variant="outline" className="min-h-10" disabled={saving} onClick={distributeCovers}>
              Distribuisci {unassignedCovers.length} {unassignedCovers.length === 1 ? "coperto" : "coperti"} ai conti
            </Button>
          )}
          <p className="text-xs text-[hsl(var(--pg-muted-foreground))]">
            Tocca una o più righe per scegliere il conto, oppure trascinale.
          </p>
        </div>
      )}
      <div
        className={large ? "grid min-h-0 flex-1 gap-3 pb-2" : "flex gap-2 overflow-x-auto pb-2"}
        style={
          large
            ? { gridTemplateColumns: `repeat(${columns.checks.length + 1}, minmax(180px, 1fr))` }
            : undefined
        }
      >
        <DropColumn
          id="unassigned"
          title="Non assegnato"
          lines={columns.unassigned}
          selectedIds={selected}
          onToggleLine={toggleLine}
          large={large}
        />
        {columns.checks.map((check) => (
          <DropColumn
            key={check.id}
            id={check.id}
            title={check.label}
            lines={check.lines}
            total={check.total}
            paid={check.paid}
            selectedIds={selected}
            onToggleLine={toggleLine}
            large={large}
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
      <DragOverlay>
        {activeLine ? <DraggableLine line={activeLine} large={large} /> : null}
      </DragOverlay>
      </div>
    </DndContext>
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
              large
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
