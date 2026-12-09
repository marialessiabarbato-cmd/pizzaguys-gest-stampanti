import { Button } from "@pizzaguys/ui";
import { useMemo, useState } from "react";
import { normalizeCourse, stepLabel } from "../course";
import type { SubmittedLine } from "../types";
import { BottomSheet, bottomSheetFooterClass } from "./BottomSheet";

/**
 * Storno in blocco dei piatti già inviati, con la stessa selezione di "Sposta piatti":
 * si scelgono più righe (per portata, "Tutti/Nessuno") e si conferma una volta sola.
 * Ogni riga viene stornata per intero (quantità residua).
 */
export function BulkStornoSheet({
  lines,
  fromCourse,
  onConfirm,
  onCancel,
}: {
  lines: SubmittedLine[];
  /** Portata toccata: i suoi piatti partono già selezionati. Nessuna = parte tutto deselezionato. */
  fromCourse?: number | null;
  onConfirm: (lines: SubmittedLine[]) => void;
  onCancel: () => void;
}) {
  const open = useMemo(
    () => lines.filter((l) => l.quantity - (l.voidedQuantity ?? 0) > 0),
    [lines],
  );
  const [selected, setSelected] = useState<Set<string>>(
    () =>
      new Set(
        fromCourse == null
          ? []
          : open.filter((l) => normalizeCourse(l.course ?? 1) === normalizeCourse(fromCourse)).map((l) => l.lineId),
      ),
  );

  const byCourse = useMemo(() => {
    const map = new Map<number, SubmittedLine[]>();
    for (const l of open) {
      const c = normalizeCourse(l.course ?? 1);
      map.set(c, [...(map.get(c) ?? []), l]);
    }
    return [...map.entries()].sort(([a], [b]) => a - b);
  }, [open]);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const toggleCourse = (group: SubmittedLine[]) =>
    setSelected((prev) => {
      const next = new Set(prev);
      const all = group.every((l) => next.has(l.lineId));
      for (const l of group) {
        if (all) next.delete(l.lineId);
        else next.add(l.lineId);
      }
      return next;
    });

  const chosen = open.filter((l) => selected.has(l.lineId));
  const pieces = chosen.reduce((n, l) => n + (l.quantity - (l.voidedQuantity ?? 0)), 0);

  return (
    <BottomSheet maxHeightClass="max-h-[88dvh]" onDismiss={onCancel}>
      <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[hsl(var(--pg-border))] px-4 pb-2">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold leading-tight">Storna piatti</h2>
          <p className="text-xs text-[hsl(var(--pg-muted-foreground))]">
            Scegli i piatti da annullare: ogni riga viene stornata per intero.
          </p>
        </div>
        <button
          type="button"
          onClick={onCancel}
          aria-label="Annulla"
          className="min-h-11 min-w-11 shrink-0 rounded-full text-xl text-[hsl(var(--pg-muted-foreground))]"
        >
          ✕
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
        {byCourse.map(([course, group]) => {
          const all = group.every((l) => selected.has(l.lineId));
          return (
            <section key={course}>
              <div className="mb-1 flex items-center justify-between px-1">
                <span className="text-xs font-bold uppercase tracking-wide text-[hsl(var(--pg-muted-foreground))]">
                  {stepLabel(course)}
                </span>
                <button
                  type="button"
                  onClick={() => toggleCourse(group)}
                  className="min-h-9 rounded-lg px-2 text-sm font-medium text-[hsl(var(--pg-primary))]"
                >
                  {all ? "Nessuno" : "Tutti"}
                </button>
              </div>
              <ul className="divide-y divide-[hsl(var(--pg-border))] overflow-hidden rounded-xl border border-[hsl(var(--pg-border))]">
                {group.map((l) => {
                  const on = selected.has(l.lineId);
                  const remaining = l.quantity - (l.voidedQuantity ?? 0);
                  return (
                    <li key={l.lineId}>
                      <label
                        className={`flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2 ${
                          on ? "bg-red-500/5" : ""
                        }`}
                      >
                        <input
                          type="checkbox"
                          className="h-5 w-5 shrink-0"
                          checked={on}
                          onChange={() => toggle(l.lineId)}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block font-medium leading-snug">
                            {remaining}× {l.name}
                          </span>
                          {(l.variants?.length ?? 0) > 0 && (
                            <span className="block break-words text-xs text-[hsl(var(--pg-muted-foreground))]">
                              {(l.variants ?? [])
                                .map((v) => (v.type === "REMOVE" ? `−${v.name}` : `+${v.name}`))
                                .join(", ")}
                            </span>
                          )}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </div>

      <div className={`${bottomSheetFooterClass} shrink-0 flex-col`}>
        <Button
          variant="danger"
          className="min-h-12 w-full"
          disabled={chosen.length === 0}
          onClick={() => onConfirm(chosen)}
        >
          {chosen.length === 0
            ? "Scegli almeno un piatto"
            : `Storna ${pieces} ${pieces === 1 ? "piatto" : "piatti"}`}
        </Button>
      </div>
    </BottomSheet>
  );
}
