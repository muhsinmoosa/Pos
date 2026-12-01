import { parseMoney, toMoneyInput, type MenuItem, type StockLine, type StockReason, type Table } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { dateTime, qty, roundQty } from "../../lib/format";
import { FoodDot, NoOutlet, useOutlet } from "./common";
import { useCategories, useMenu } from "./OrderScreen";

type Tab = "stock" | "dishes" | "tables";
const TABS: { id: Tab; label: string }[] = [
  { id: "stock", label: "Ingredient stock" },
  { id: "dishes", label: "Dish availability" },
  { id: "tables", label: "Tables" },
];

/** Managers: ingredient stock, which dishes are on today (and outlet prices), and the outlet's tables. */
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

// ---------- Dish availability ----------

/** The outlet price override, if any: the outlet answer only carries the price in force. */
const overrideOf = (it: MenuItem) => (it.outlet && it.outlet.price !== it.price ? it.outlet.price : null);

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
  return (
    <section>
      <div className="filters">
        <input className="search" placeholder="Search dishes" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="muted small">
          Switch a dish off when the kitchen can't make it today (also sold out online). {off > 0 && <span className="badge danger">{off} off</span>}
        </span>
      </div>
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
                  {m(o?.price ?? it.price)}
                  {ov != null && <span className="badge small">outlet price</span>}
                </td>
                <td className={`num ${o?.portionsLeft === 0 ? "error-text" : ""}`}>
                  {o?.portionsLeft == null ? <span className="muted">not tracked</span> : o.portionsLeft}
                </td>
                <td>
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={!!o?.enabled}
                      disabled={set.isPending}
                      onChange={(e) => set.mutate({ it, enabled: e.target.checked, priceOverride: ov })}
                      aria-label={`${it.name} on today`}
                    />
                    <span />
                  </label>
                  {o && o.enabled && !o.available && <span className="badge danger small">sold out</span>}
                </td>
                <td className="actions">
                  <button className="small" onClick={() => setPriceFor(it)}>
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
              Use menu price
            </button>
          )}
          <button className="primary" disabled={!ok || busy} onClick={() => onSave(p)}>
            Save
          </button>
        </>
      }
    >
      <p className="muted">Menu price {m(item.price)}. Leave empty to use it here too.</p>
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
