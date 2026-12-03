import {
  parseMoney,
  toMoneyInput,
  type MenuItem,
  type RestaurantStockCount,
  type StockLine,
  type StockReason,
  type Table,
  type WasteReason,
} from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { dateTime, qty, roundQty } from "../../lib/format";
import { FoodDot, NoOutlet, useOutlet } from "./common";
import { posQty, WASTE_REASONS, wasteLabel } from "./menuForm";
import { useCategories, useMenu } from "./OrderScreen";

type Tab = "stock" | "production" | "wastage" | "count" | "dishes" | "tables";
const TABS: { id: Tab; label: string }[] = [
  { id: "stock", label: "Ingredient stock" },
  { id: "production", label: "Production" },
  { id: "wastage", label: "Wastage" },
  { id: "count", label: "Day-end count" },
  { id: "dishes", label: "Dish availability" },
  { id: "tables", label: "Tables" },
];

/**
 * Managers: ingredient stock, prep production, wastage, the day-end count, which dishes are on today (and outlet
 * prices), and the outlet's tables.
 */
export function StockPage() {
  const { store } = useOutlet();
  const [tab, setTab] = useState<Tab>("stock");
  if (!store) return <NoOutlet />;
  return (
    <div className="page">
      <div className="page-head">
        <h1>Stock & outlet</h1>
        <span className="muted">{store.name}</span>
      </div>
      <div className="seg" style={{ marginBottom: 12 }}>
        {TABS.map((t) => (
          <button key={t.id} className={tab === t.id ? "active" : ""} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === "stock" && <IngredientStock />}
      {tab === "production" && <ProductionTab />}
      {tab === "wastage" && <WastageTab />}
      {tab === "count" && <CountTab />}
      {tab === "dishes" && <DishAvailability />}
      {tab === "tables" && <Tables />}
    </div>
  );
}

// ---------- Ingredient stock ----------

function IngredientStock() {
  const { sid } = useOutlet();
  const [lowOnly, setLowOnly] = useState(false);
  const [q, setQ] = useState("");
  const [adjust, setAdjust] = useState<StockLine | null>(null);
  const [history, setHistory] = useState<StockLine | null>(null);
  const stock = useQuery({ queryKey: ["restaurant", "stock", sid, lowOnly], queryFn: () => api.restaurant.stock(sid, lowOnly || undefined) });
  const s = q.trim().toLowerCase();
  const list = (stock.data ?? []).filter((l) => !s || l.ingredient.name.toLowerCase().includes(s));
  const lowCount = stock.data?.filter((l) => l.low).length ?? 0;
  return (
    <section>
      <div className="filters">
        <input className="search" placeholder="Search ingredients" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="check">
          <input type="checkbox" checked={lowOnly} onChange={(e) => setLowOnly(e.target.checked)} />
          Low only
        </label>
        {!lowOnly && lowCount > 0 && <span className="badge warn">{lowCount} low</span>}
      </div>
      <ErrorBanner error={stock.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Ingredient</th>
            <th className="num">On hand</th>
            <th className="num">Reorder at</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.map((l) => (
            <tr key={l.ingredient.id}>
              <td className="strong">
                {l.ingredient.name}
                {l.low && <span className="badge warn small">low</span>}
              </td>
              <td className={`num strong ${l.quantity <= 0 ? "error-text" : l.low ? "warn-text" : ""}`}>{qty(l.quantity, l.ingredient.unit)}</td>
              <td className="num">{qty(l.reorderLevel, l.ingredient.unit)}</td>
              <td className="actions">
                <button className="small primary" onClick={() => setAdjust(l)}>
                  Adjust
                </button>
                <button className="small" onClick={() => setHistory(l)}>
                  Movements
                </button>
              </td>
            </tr>
          ))}
          {stock.data && list.length === 0 && (
            <tr>
              <td colSpan={4} className="empty">
                {lowOnly ? "Nothing is below its reorder level." : "No ingredients. An owner adds them under Menu & recipes."}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {adjust && <AdjustDialog line={adjust} onClose={() => setAdjust(null)} />}
      {history && <MovementsDialog line={history} onClose={() => setHistory(null)} />}
    </section>
  );
}

const REASONS: { id: StockReason; label: string; help: string }[] = [
  { id: "purchase", label: "Purchase", help: "Bought / received (adds stock)." },
  { id: "count", label: "Count", help: "Stock take: set what is on hand." },
  { id: "waste", label: "Waste", help: "Spoiled, spilt or thrown away (removes stock)." },
  { id: "correction", label: "Correction", help: "Fix a mistake; negative removes." },
];

function AdjustDialog({ line, onClose }: { line: StockLine; onClose: () => void }) {
  const { sid } = useOutlet();
  const qc = useQueryClient();
  const unit = line.ingredient.unit;
  const [reason, setReason] = useState<StockReason>("purchase");
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const [reorder, setReorder] = useState(String(line.reorderLevel));
  const n = roundQty(Number(text));
  const r = roundQty(Number(reorder));
  const hasQty = text.trim() !== "";
  const qtyOk = !hasQty || (Number.isFinite(n) && (reason === "correction" ? n !== 0 : reason === "count" ? n >= 0 : n > 0));
  const reorderChanged = reorder.trim() !== "" && Number.isFinite(r) && r >= 0 && r !== line.reorderLevel;
  const valid = qtyOk && (hasQty || reorderChanged) && (reorder.trim() === "" || (Number.isFinite(r) && r >= 0));
  const after = !hasQty || !qtyOk ? null : reason === "count" ? n : roundQty(line.quantity + (reason === "waste" ? -n : n));
  const save = useMutation({
    mutationFn: () =>
      api.restaurant.adjustStock(sid, {
        ingredientId: line.ingredient.id,
        ...(hasQty ? (reason === "count" ? { setTo: n } : { change: reason === "waste" ? -n : n }) : {}),
        reason: hasQty ? reason : undefined,
        note: note.trim() || undefined,
        reorderLevel: reorderChanged ? r : undefined,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["restaurant", "stock", sid] });
      void qc.invalidateQueries({ queryKey: ["restaurant", "menu", sid] });
      onClose();
    },
  });
  return (
    <Modal
      title={`${line.ingredient.name} — ${qty(line.quantity, unit)} on hand`}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!valid || save.isPending} onClick={() => save.mutate()}>
            Save
          </button>
        </>
      }
    >
      <div className="seg">
        {REASONS.map((x) => (
          <button key={x.id} className={reason === x.id ? "active" : ""} onClick={() => setReason(x.id)}>
            {x.label}
          </button>
        ))}
      </div>
      <p className="muted small">{REASONS.find((x) => x.id === reason)?.help}</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) save.mutate();
        }}
      >
        <label className="field">
          <span>
            {reason === "count" ? "Counted quantity" : "Quantity"} ({unit})
          </span>
          <input className={`xl-input${qtyOk ? "" : " invalid"}`} inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} autoFocus />
        </label>
        {after != null && (
          <p className="muted">
            After: <strong>{qty(after, unit)}</strong>
          </p>
        )}
        <div className="grid2">
          <label className="field">
            <span>Note (optional)</span>
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="Supplier, bill no.…" />
          </label>
          <label className="field">
            <span>Reorder level ({unit})</span>
            <input inputMode="decimal" value={reorder} onChange={(e) => setReorder(e.target.value)} />
          </label>
        </div>
        <button type="submit" hidden />
      </form>
      <ErrorBanner error={save.error} />
    </Modal>
  );
}

const MOVE_LABEL: Record<string, string> = {
  purchase: "Purchase",
  count: "Count",
  waste: "Waste",
  correction: "Correction",
  kot: "Used (KOT)",
  kot_cancelled: "Returned (cancelled KOT)",
  production: "Made (production)",
  production_use: "Used in production",
  transfer_out: "Sent to an outlet",
  transfer_in: "From the central kitchen",
};

function MovementsDialog({ line, onClose }: { line: StockLine; onClose: () => void }) {
  const { sid, tz } = useOutlet();
  const moves = useQuery({ queryKey: ["restaurant", "movements", sid, line.ingredient.id], queryFn: () => api.restaurant.movements(sid, line.ingredient.id) });
  return (
    <Modal title={`${line.ingredient.name} — movements`} onClose={onClose} wide>
      <ErrorBanner error={moves.error} />
      <table className="table compact">
        <thead>
          <tr>
            <th>When</th>
            <th>What</th>
            <th className="num">Change</th>
            <th>Note</th>
          </tr>
        </thead>
        <tbody>
          {moves.data?.map((mv) => (
            <tr key={mv.id}>
              <td>{dateTime(mv.createdAt, tz)}</td>
              <td>{MOVE_LABEL[mv.reason] ?? mv.reason}</td>
              <td className={`num ${mv.change < 0 ? "error-text" : "ok-text"}`}>
                {mv.change > 0 ? "+" : ""}
                {qty(mv.change, line.ingredient.unit)}
              </td>
              <td className="muted">{mv.note}</td>
            </tr>
          ))}
          {moves.data?.length === 0 && (
            <tr>
              <td colSpan={4} className="muted">
                No movements yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </Modal>
  );
}

// ---------- Production (prep items) ----------

/** Stock lines, shared by the production, wastage and count tabs. */
function useStock(sid: string) {
  return useQuery({ queryKey: ["restaurant", "stock", sid, false], queryFn: () => api.restaurant.stock(sid) });
}

function ProductionTab() {
  const { sid, today, tz, m } = useOutlet();
  const qc = useQueryClient();
  const stock = useStock(sid);
  const done = useQuery({ queryKey: ["restaurant", "production", sid, today], queryFn: () => api.restaurant.productions(sid, today) });
  const preps = (stock.data ?? []).filter((l) => l.ingredient.prep);
  const [id, setId] = useState("");
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const line = preps.find((l) => l.ingredient.id === id);
  const n = posQty(text);
  const onHand = useMemo(() => new Map((stock.data ?? []).map((l) => [l.ingredient.id, l])), [stock.data]);
  const make = useMutation({
    mutationFn: () => api.restaurant.produce(sid, { ingredientId: id, quantity: n, note: note.trim() || undefined }),
    onSuccess: () => {
      setText("");
      setNote("");
      void qc.invalidateQueries({ queryKey: ["restaurant", "production", sid] });
      void qc.invalidateQueries({ queryKey: ["restaurant", "stock", sid] });
      void qc.invalidateQueries({ queryKey: ["restaurant", "menu", sid] });
    },
  });
  const g = line?.ingredient;
  const batches = g && Number.isFinite(n) && g.yield > 0 ? n / g.yield : 0;
  return (
    <section className="grid2 top">
      <div className="panel">
        <h2>Make a prep item</h2>
        <ErrorBanner error={stock.error ?? make.error} />
        {stock.data && preps.length === 0 && <p className="muted">No prep items. An owner marks an ingredient as a prep item (with its batch recipe) under Menu & recipes.</p>}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (g && Number.isFinite(n)) make.mutate();
          }}
        >
          <label className="field">
            <span>Prep item</span>
            <select value={id} onChange={(e) => setId(e.target.value)}>
              <option value="">— choose —</option>
              {preps.map((l) => (
                <option key={l.ingredient.id} value={l.ingredient.id}>
                  {l.ingredient.name} ({qty(l.quantity, l.ingredient.unit)} on hand)
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Quantity made{g ? ` (${g.unit}; one batch = ${qty(g.yield, g.unit)})` : ""}</span>
            <input className={text && !Number.isFinite(n) ? "invalid" : ""} inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} />
          </label>
          <label className="field">
            <span>Note (optional)</span>
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} />
          </label>
          {g && batches > 0 && (
            <table className="table compact">
              <thead>
                <tr>
                  <th>Uses</th>
                  <th className="num">Quantity</th>
                  <th className="num">On hand</th>
                </tr>
              </thead>
              <tbody>
                {g.prepRecipe.map((r) => {
                  const need = roundQty(r.quantity * batches);
                  const have = onHand.get(r.ingredientId)?.quantity ?? 0;
                  return (
                    <tr key={r.ingredientId}>
                      <td>{r.name}</td>
                      <td className="num">{qty(need, r.unit)}</td>
                      <td className={`num ${have < need ? "warn-text" : ""}`}>{qty(have, r.unit)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          <button className="primary" disabled={!g || !Number.isFinite(n) || make.isPending}>
            Make
          </button>
        </form>
      </div>
      <div className="panel">
        <h2>Made today</h2>
        <ErrorBanner error={done.error} />
        <table className="table compact">
          <thead>
            <tr>
              <th>When</th>
              <th>Item</th>
              <th className="num">Made</th>
              <th className="num">Cost</th>
            </tr>
          </thead>
          <tbody>
            {done.data?.map((p) => (
              <tr key={p.id}>
                <td>{dateTime(p.createdAt, tz)}</td>
                <td>
                  {p.name}
                  {p.note && <div className="muted small">{p.note}</div>}
                </td>
                <td className="num">{qty(p.quantity, p.unit)}</td>
                <td className="num">{m(p.cost)}</td>
              </tr>
            ))}
            {done.data?.length === 0 && (
              <tr>
                <td colSpan={4} className="muted">
                  Nothing made yet today.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ---------- Wastage ----------


function WastageTab() {
  const { sid, today, tz, m } = useOutlet();
  const qc = useQueryClient();
  const stock = useStock(sid);
  const menu = useMenu(sid);
  const report = useQuery({ queryKey: ["restaurant", "wastage", sid, today, today], queryFn: () => api.restaurant.wastageReport(sid, { from: today, to: today }) });
  const [what, setWhat] = useState<"ingredient" | "dish">("ingredient");
  const [id, setId] = useState("");
  const [text, setText] = useState("");
  const [reason, setReason] = useState<WasteReason>("spoiled");
  const [note, setNote] = useState("");
  const n = posQty(text);
  const unit = what === "ingredient" ? stock.data?.find((l) => l.ingredient.id === id)?.ingredient.unit : undefined;
  const valid = id && Number.isFinite(n);
  const save = useMutation({
    mutationFn: () =>
      api.restaurant.waste(sid, { ...(what === "ingredient" ? { ingredientId: id } : { itemId: id }), quantity: n, reason, note: note.trim() || undefined }),
    onSuccess: () => {
      setText("");
      setNote("");
      void qc.invalidateQueries({ queryKey: ["restaurant", "wastage", sid] });
      void qc.invalidateQueries({ queryKey: ["restaurant", "stock", sid] });
      void qc.invalidateQueries({ queryKey: ["restaurant", "menu", sid] });
    },
  });
  return (
    <section className="grid2 top">
      <div className="panel">
        <h2>Record wastage</h2>
        <p className="muted small">An ingredient leaves stock; a dish writes off its recipe. Recorded at cost.</p>
        <div className="seg" style={{ marginBottom: 8 }}>
          <button className={what === "ingredient" ? "active" : ""} onClick={() => (setWhat("ingredient"), setId(""))}>
            Ingredient
          </button>
          <button className={what === "dish" ? "active" : ""} onClick={() => (setWhat("dish"), setId(""))}>
            Dish
          </button>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) save.mutate();
          }}
        >
          <label className="field">
            <span>{what === "ingredient" ? "Ingredient" : "Dish"}</span>
            <select value={id} onChange={(e) => setId(e.target.value)}>
              <option value="">— choose —</option>
              {what === "ingredient"
                ? stock.data?.map((l) => (
                    <option key={l.ingredient.id} value={l.ingredient.id}>
                      {l.ingredient.name}
                    </option>
                  ))
                : menu.data?.map((it) => (
                    <option key={it.id} value={it.id}>
                      {it.name}
                    </option>
                  ))}
            </select>
          </label>
          <div className="grid2">
            <label className="field">
              <span>Quantity{unit ? ` (${unit})` : what === "dish" ? " (portions)" : ""}</span>
              <input className={text && !Number.isFinite(n) ? "invalid" : ""} inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} />
            </label>
            <label className="field">
              <span>Reason</span>
              <select value={reason} onChange={(e) => setReason(e.target.value as WasteReason)}>
                {WASTE_REASONS.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="field">
            <span>Note (optional)</span>
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} />
          </label>
          <button className="primary" disabled={!valid || save.isPending}>
            Record
          </button>
        </form>
        <ErrorBanner error={stock.error ?? menu.error ?? save.error} />
      </div>
      <div className="panel">
        <div className="section-head">
          <h2>Today</h2>
          <div className="spacer" />
          {report.data && <strong>{m(report.data.cost)}</strong>}
        </div>
        <ErrorBanner error={report.error} />
        <table className="table compact">
          <thead>
            <tr>
              <th>When</th>
              <th>What</th>
              <th>Reason</th>
              <th className="num">Qty</th>
              <th className="num">Cost</th>
            </tr>
          </thead>
          <tbody>
            {report.data?.entries.map((w) => (
              <tr key={w.id}>
                <td>{dateTime(w.createdAt, tz)}</td>
                <td>
                  {w.name}
                  {w.itemId && <span className="badge small">dish</span>}
                  {w.note && <div className="muted small">{w.note}</div>}
                </td>
                <td>{wasteLabel(w.reason)}</td>
                <td className="num">{qty(w.quantity)}</td>
                <td className="num">{m(w.cost)}</td>
              </tr>
            ))}
            {report.data?.entries.length === 0 && (
              <tr>
                <td colSpan={5} className="muted">
                  No wastage recorded today.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ---------- Day-end count ----------

function CountTab() {
  const { sid, tz, m } = useOutlet();
  const qc = useQueryClient();
  const stock = useStock(sid);
  const counts = useQuery({ queryKey: ["restaurant", "stock-counts", sid], queryFn: () => api.restaurant.stockCounts(sid) });
  const [counted, setCounted] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const [q, setQ] = useState("");
  const [result, setResult] = useState<RestaurantStockCount | null>(null);
  const [view, setView] = useState<string | null>(null);
  // Only filled rows go: what wasn't counted keeps its stock.
  const lines = Object.entries(counted)
    .filter(([, t]) => t.trim() !== "")
    .map(([ingredientId, t]) => ({ ingredientId, counted: roundQty(Number(t)) }));
  const ok = lines.every((l) => Number.isFinite(l.counted) && l.counted >= 0);
  const save = useMutation({
    mutationFn: () => api.restaurant.countStock(sid, { note: note.trim() || undefined, lines }),
    onSuccess: (c) => {
      setResult(c);
      setCounted({});
      setNote("");
      void qc.invalidateQueries({ queryKey: ["restaurant", "stock", sid] });
      void qc.invalidateQueries({ queryKey: ["restaurant", "stock-counts", sid] });
      void qc.invalidateQueries({ queryKey: ["restaurant", "menu", sid] });
    },
  });
  const s = q.trim().toLowerCase();
  const list = (stock.data ?? []).filter((l) => !s || l.ingredient.name.toLowerCase().includes(s));
  return (
    <section>
      <div className="filters">
        <input className="search" placeholder="Search ingredients" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="muted small">Fill in what you counted; empty rows keep their stock. Stock becomes the count and the difference is kept.</span>
        <div className="spacer" />
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" maxLength={300} aria-label="Count note" />
        <button className="primary" disabled={!lines.length || !ok || save.isPending} onClick={() => confirm(`Save the count of ${lines.length} ingredient${lines.length === 1 ? "" : "s"}?`) && save.mutate()}>
          Save count ({lines.length})
        </button>
      </div>
      <ErrorBanner error={stock.error ?? save.error} />
      {result && <CountLines count={result} title="Count saved" onClose={() => setResult(null)} />}
      <table className="table" data-testid="count-table">
        <thead>
          <tr>
            <th>Ingredient</th>
            <th className="num">Expected</th>
            <th className="num">Counted</th>
            <th className="num">Difference</th>
          </tr>
        </thead>
        <tbody>
          {list.map((l) => {
            const t = counted[l.ingredient.id] ?? "";
            const c = roundQty(Number(t));
            const filled = t.trim() !== "";
            const bad = filled && !(Number.isFinite(c) && c >= 0);
            const diff = filled && !bad ? roundQty(c - l.quantity) : null;
            return (
              <tr key={l.ingredient.id}>
                <td className="strong">{l.ingredient.name}</td>
                <td className="num">{qty(l.quantity, l.ingredient.unit)}</td>
                <td className="num">
                  <input
                    className={`qty-input${bad ? " invalid" : ""}`}
                    inputMode="decimal"
                    value={t}
                    onChange={(e) => setCounted((cur) => ({ ...cur, [l.ingredient.id]: e.target.value }))}
                    aria-label={`${l.ingredient.name} counted`}
                  />{" "}
                  <span className="muted small">{l.ingredient.unit}</span>
                </td>
                <td className={`num ${diff == null ? "" : diff < 0 ? "error-text" : diff > 0 ? "ok-text" : ""}`}>
                  {diff == null ? "" : `${diff > 0 ? "+" : ""}${qty(diff, l.ingredient.unit)}`}
                  {diff != null && diff !== 0 && <span className="muted small"> {m(Math.round(diff * l.ingredient.cost))}</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <section className="panel" style={{ marginTop: 16 }}>
        <h2>Past counts</h2>
        <ErrorBanner error={counts.error} />
        <table className="table compact">
          <thead>
            <tr>
              <th>When</th>
              <th>Note</th>
              <th className="num">Lines</th>
              <th className="num">Variance cost</th>
            </tr>
          </thead>
          <tbody>
            {counts.data?.map((c) => (
              <tr key={c.id} className="clickable" onClick={() => setView(c.id)}>
                <td>{dateTime(c.createdAt, tz)}</td>
                <td className="muted">{c.note}</td>
                <td className="num">{c.lines?.length || ""}</td>
                <td className={`num strong ${c.varianceCost < 0 ? "error-text" : ""}`}>{m(c.varianceCost)}</td>
              </tr>
            ))}
            {counts.data?.length === 0 && (
              <tr>
                <td colSpan={4} className="muted">
                  No counts yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>
      {view && <CountDialog id={view} onClose={() => setView(null)} />}
    </section>
  );
}

function CountDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const { sid, tz } = useOutlet();
  const c = useQuery({ queryKey: ["restaurant", "stock-count", sid, id], queryFn: () => api.restaurant.stockCount(sid, id) });
  return (
    <Modal title={c.data ? `Count of ${dateTime(c.data.createdAt, tz)}` : "Count"} onClose={onClose} wide>
      <ErrorBanner error={c.error} />
      {c.data && <CountLines count={c.data} />}
    </Modal>
  );
}

/** A count's lines: expected, counted, variance and its cost, with the total. */
function CountLines({ count, title, onClose }: { count: RestaurantStockCount; title?: string; onClose?: () => void }) {
  const { m } = useOutlet();
  return (
    <div className={title ? "panel" : ""} style={title ? { marginBottom: 12 } : undefined}>
      {title && (
        <div className="section-head">
          <h2>{title}</h2>
          <div className="spacer" />
          {onClose && (
            <button className="icon-btn" onClick={onClose} aria-label="Close">
              ×
            </button>
          )}
        </div>
      )}
      {count.note && <p className="muted">{count.note}</p>}
      <table className="table compact">
        <thead>
          <tr>
            <th>Ingredient</th>
            <th className="num">Expected</th>
            <th className="num">Counted</th>
            <th className="num">Variance</th>
            <th className="num">Cost</th>
          </tr>
        </thead>
        <tbody>
          {count.lines.map((l) => (
            <tr key={l.ingredientId}>
              <td>{l.name}</td>
              <td className="num">{qty(l.expected, l.unit)}</td>
              <td className="num">{qty(l.counted, l.unit)}</td>
              <td className={`num ${l.variance < 0 ? "error-text" : l.variance > 0 ? "ok-text" : ""}`}>
                {l.variance > 0 ? "+" : ""}
                {qty(l.variance, l.unit)}
              </td>
              <td className="num">{m(l.varianceCost)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={4} className="strong">
              Total variance
            </td>
            <td className={`num strong ${count.varianceCost < 0 ? "error-text" : ""}`}>{m(count.varianceCost)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

// ---------- Dish availability ----------

// The outlet's own price (null = the menu price), as the server reports it.
const overrideOf = (it: MenuItem) => it.outlet?.priceOverride ?? null;

function DishAvailability() {
  const { sid, bid, m } = useOutlet();
  const qc = useQueryClient();
  const menu = useMenu(sid);
  const cats = useCategories(bid);
  const [q, setQ] = useState("");
  const [priceFor, setPriceFor] = useState<MenuItem | null>(null);
  const set = useMutation({
    mutationFn: (v: { it: MenuItem; enabled: boolean; priceOverride: number | null }) =>
      // Always send the price: leaving it out would reset an outlet price to the menu price.
      api.restaurant.setOutletItem(sid, v.it.id, { enabled: v.enabled, priceOverride: v.priceOverride }),
    onSuccess: (it) => {
      qc.setQueryData<MenuItem[]>(["restaurant", "menu", sid], (old) => old?.map((x) => (x.id === it.id ? it : x)));
      setPriceFor(null);
    },
  });
  const catName = useMemo(() => new Map((cats.data ?? []).map((c) => [c.id, c.name])), [cats.data]);
  const s = q.trim().toLowerCase();
  const list = (menu.data ?? []).filter((i) => !s || i.name.toLowerCase().includes(s) || i.shortCode.toLowerCase().startsWith(s));
  const off = menu.data?.filter((i) => i.outlet && !i.outlet.enabled).length ?? 0;
  const first = menu.data?.[0]?.outlet;
  return (
    <section>
      <div className="filters">
        <input className="search" placeholder="Search dishes" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="muted small">
          Switch a dish off when the kitchen can't make it today (also sold out online). {off > 0 && <span className="badge danger">{off} off</span>}
        </span>
      </div>
      {(first?.priceLocked || first?.switchLocked) && (
        <div className="banner">
          Head office sets {first.priceLocked && first.switchLocked ? "prices and which dishes are on" : first.priceLocked ? "prices" : "which dishes are on"} for
          every outlet (chain controls).
        </div>
      )}
      <ErrorBanner error={menu.error ?? set.error} />
      <table className="table" data-testid="availability">
        <thead>
          <tr>
            <th>Dish</th>
            <th>Category</th>
            <th className="num">Price here</th>
            <th className="num">Portions left</th>
            <th>On today</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.map((it) => {
            const o = it.outlet;
            const ov = overrideOf(it);
            return (
              <tr key={it.id}>
                <td className="strong">
                  <FoodDot type={it.foodType} /> {it.name} <span className="mono muted">{it.shortCode}</span>
                </td>
                <td>{it.categoryId ? catName.get(it.categoryId) : "—"}</td>
                <td className="num">
                  {it.variants.length ? it.variants.map((v) => `${v.name} ${m(v.price)}`).join(" · ") : m(o?.price ?? it.price)}
                  {it.variants.length ? null : ov != null ? (
                    <span className="badge small">outlet price</span>
                  ) : (
                    o?.zonePrice != null && <span className="badge small">zone price</span>
                  )}
                </td>
                <td className={`num ${o?.portionsLeft === 0 ? "error-text" : ""}`}>
                  {o?.portionsLeft == null ? <span className="muted">not tracked</span> : o.portionsLeft}
                </td>
                <td>
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={!!o?.enabled}
                      disabled={set.isPending || !!o?.switchLocked}
                      title={o?.switchLocked ? "Head office switches dishes on and off" : undefined}
                      onChange={(e) => set.mutate({ it, enabled: e.target.checked, priceOverride: ov })}
                      aria-label={`${it.name} on today`}
                    />
                    <span />
                  </label>
                  {o && o.enabled && !o.available && <span className="badge danger small">sold out</span>}
                </td>
                <td className="actions">
                  <button
                    className="small"
                    disabled={!!o?.priceLocked || it.variants.length > 0}
                    title={
                      o?.priceLocked
                        ? "Head office sets prices for every outlet"
                        : it.variants.length
                          ? "Sold by variant: its prices are set on the menu or in a price zone"
                          : undefined
                    }
                    onClick={() => setPriceFor(it)}
                  >
                    Price
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {priceFor && (
        <PriceDialog
          item={priceFor}
          busy={set.isPending}
          error={set.error}
          onClose={() => setPriceFor(null)}
          onSave={(p) => set.mutate({ it: priceFor, enabled: priceFor.outlet?.enabled ?? true, priceOverride: p })}
        />
      )}
    </section>
  );
}

function PriceDialog({
  item,
  busy,
  error,
  onClose,
  onSave,
}: {
  item: MenuItem;
  busy: boolean;
  error: unknown;
  onClose: () => void;
  onSave: (priceOverride: number | null) => void;
}) {
  const { currency, m } = useOutlet();
  const ov = overrideOf(item);
  const [text, setText] = useState(ov != null ? toMoneyInput(ov, currency) : "");
  const p = text.trim() ? parseMoney(text, currency) : null;
  const ok = p === null || (Number.isFinite(p) && p >= 0);
  return (
    <Modal
      title={`${item.name} — price at this outlet`}
      onClose={onClose}
      footer={
        <>
          {ov != null && (
            <button onClick={() => onSave(null)} disabled={busy}>
              {item.outlet?.zonePrice != null ? "Use zone price" : "Use menu price"}
            </button>
          )}
          <button className="primary" disabled={!ok || busy} onClick={() => onSave(p)}>
            Save
          </button>
        </>
      }
    >
      <p className="muted">
        Menu price {m(item.price)}
        {item.outlet?.zonePrice != null && <>, zone price {m(item.outlet.zonePrice)}</>}. Leave empty to use{" "}
        {item.outlet?.zonePrice != null ? "the zone price" : "it here too"}.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) onSave(p);
        }}
      >
        <label className="field">
          <span>Outlet price</span>
          <input className="xl-input" inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} autoFocus />
        </label>
      </form>
      <ErrorBanner error={error} />
    </Modal>
  );
}

// ---------- Tables ----------

function Tables() {
  const { sid } = useOutlet();
  const qc = useQueryClient();
  const tables = useQuery({ queryKey: ["restaurant", "tables", sid], queryFn: () => api.restaurant.tables(sid) });
  const [edit, setEdit] = useState<Table | "new" | null>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["restaurant", "tables", sid] });
    void qc.invalidateQueries({ queryKey: ["restaurant", "floor", sid] });
  };
  const remove = useMutation({
    mutationFn: (t: Table) => api.restaurant.updateTable(sid, t.id, { name: t.name, area: t.area, seats: t.seats, active: false }),
    onSuccess: refresh,
  });
  const list = (tables.data ?? []).filter((t) => t.active);
  return (
    <section>
      <div className="filters">
        <span className="muted">Tables are grouped by area on the floor.</span>
        <div className="spacer" />
        <button className="primary" onClick={() => setEdit("new")}>
          + Table
        </button>
      </div>
      <ErrorBanner error={tables.error ?? remove.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Table</th>
            <th>Area</th>
            <th className="num">Seats</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.map((t) => (
            <tr key={t.id}>
              <td className="strong">{t.name}</td>
              <td>{t.area}</td>
              <td className="num">{t.seats}</td>
              <td className="actions">
                <button className="small" onClick={() => setEdit(t)}>
                  Edit
                </button>
                <button className="small danger" disabled={remove.isPending} onClick={() => confirm(`Remove table ${t.name}?`) && remove.mutate(t)}>
                  Remove
                </button>
              </td>
            </tr>
          ))}
          {tables.data && list.length === 0 && (
            <tr>
              <td colSpan={4} className="empty">
                No tables yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {edit && <TableEditor table={edit === "new" ? null : edit} areas={[...new Set(list.map((t) => t.area).filter(Boolean))]} onClose={() => setEdit(null)} onSaved={refresh} />}
    </section>
  );
}

function TableEditor({ table, areas, onClose, onSaved }: { table: Table | null; areas: string[]; onClose: () => void; onSaved: () => void }) {
  const { sid } = useOutlet();
  const [name, setName] = useState(table?.name ?? "");
  const [area, setArea] = useState(table?.area ?? areas[0] ?? "");
  const [seats, setSeats] = useState(String(table?.seats ?? 4));
  const n = Number(seats);
  const valid = name.trim() && Number.isInteger(n) && n >= 0;
  const save = useMutation({
    mutationFn: () =>
      table
        ? api.restaurant.updateTable(sid, table.id, { name: name.trim(), area: area.trim(), seats: n, active: true })
        : api.restaurant.createTable(sid, { name: name.trim(), area: area.trim(), seats: n }),
    onSuccess: () => {
      onSaved();
      onClose();
    },
  });
  return (
    <Modal
      title={table ? `Table ${table.name}` : "New table"}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!valid || save.isPending} onClick={() => save.mutate()}>
            Save
          </button>
        </>
      }
    >
      <form
        className="grid3"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) save.mutate();
        }}
      >
        <label className="field">
          <span>Name / number</span>
          <input value={name} onChange={(e) => setName(e.target.value)} autoFocus maxLength={30} placeholder="T1" />
        </label>
        <label className="field">
          <span>Area</span>
          <input value={area} onChange={(e) => setArea(e.target.value)} list="table-areas" maxLength={40} placeholder="Main hall" />
          <datalist id="table-areas">
            {areas.map((a) => (
              <option key={a} value={a} />
            ))}
          </datalist>
        </label>
        <label className="field">
          <span>Seats</span>
          <input value={seats} onChange={(e) => setSeats(e.target.value)} inputMode="numeric" />
        </label>
        <button type="submit" hidden />
      </form>
      <ErrorBanner error={save.error} />
    </Modal>
  );
}
