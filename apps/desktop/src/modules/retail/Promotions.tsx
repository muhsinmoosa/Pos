import {
  parseMoney,
  toMoneyInput,
  type Customer,
  type PriceList,
  type Promotion,
  type PromotionInput,
  type PromotionKind,
  type PromotionParams,
} from "@pos/api-client";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { CustomerPicker } from "../../components/CustomerPicker";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { money, pct, qty } from "../../lib/format";
import { useSession } from "../../lib/session";
import { bpsToInput, parsePercent, parseQty, ProductSearch } from "./backoffice";

const KINDS: { id: PromotionKind; label: string; help: string }[] = [
  { id: "discount", label: "Percent / amount off", help: "A percent or an amount off each unit of the chosen products or categories." },
  { id: "buy_x_get_y", label: "Buy X get Y", help: "Buy some, get more free or at a discount (the cheapest units get it)." },
  { id: "slab", label: "Quantity slabs", help: "The more bought, the bigger the discount per unit: the highest slab reached applies." },
  { id: "bundle", label: "Bundle price", help: "These products together for one price." },
];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Owners/admins: promotions the till applies by itself, and price lists for chosen customers. */
export function PromotionsPage() {
  const { business } = useSession();
  const [tab, setTab] = useState<"promotions" | "lists">("promotions");
  if (!business) return <div className="empty">No business.</div>;
  return (
    <div className="page">
      <div className="page-head">
        <h1>Promotions and price lists</h1>
        <div className="spacer" />
        <div className="seg">
          <button className={tab === "promotions" ? "active" : ""} onClick={() => setTab("promotions")}>
            Promotions
          </button>
          <button className={tab === "lists" ? "active" : ""} onClick={() => setTab("lists")}>
            Price lists
          </button>
        </div>
      </div>
      {tab === "promotions" ? <Promotions bid={business.id} /> : <PriceLists bid={business.id} />}
    </div>
  );
}

/**
 * Store managers: the promotions that apply at this store, and the store's own ones when head office lets stores
 * run promotions (chain rules).
 */
export function StorePromotionsPage() {
  const { business, store } = useSession();
  if (!business || !store) return <div className="empty">No store.</div>;
  return (
    <div className="page">
      <div className="page-head">
        <h1>Promotions at {store.name}</h1>
      </div>
      <Promotions bid={business.id} sid={store.id} />
    </div>
  );
}

// ---------- Promotions ----------

function describe(p: Promotion, currency: string): string {
  const x = p.params;
  switch (p.kind) {
    case "buy_x_get_y":
      return `Buy ${x.buyQty ?? 0} get ${x.getQty ?? 0} ${x.getPercentBps === 10000 || x.getPercentBps == null ? "free" : `${pct(x.getPercentBps)} off`}`;
    case "slab":
      return (x.slabs ?? [])
        .map((s) => `${qty(s.minQty)}+: ${s.percentBps ? pct(s.percentBps) : money(s.amount ?? 0, currency)} off`)
        .join(" · ");
    case "discount":
      return x.percentBps ? `${pct(x.percentBps)} off` : `${money(x.amount ?? 0, currency)} off each`;
    case "bundle":
      return `${(x.items ?? []).map((i) => i.qty).reduce((a, b) => a + b, 0)} items for ${money(x.price ?? 0, currency)}`;
  }
}

function schedule(p: Promotion): string {
  const parts: string[] = [];
  if (p.startsOn || p.endsOn) parts.push(`${p.startsOn ?? "…"} → ${p.endsOn ?? "…"}`);
  if (p.days.length && p.days.length < 7) parts.push(p.days.map((d) => DAYS[d]).join(", "));
  if (p.startTime || p.endTime) parts.push(`${p.startTime ?? "00:00"}–${p.endTime ?? "24:00"}`);
  return parts.join(" · ") || "Always";
}

const toInput = (p: Promotion): PromotionInput => {
  const { id: _id, createdAt: _c, ...rest } = p;
  return rest;
};

/** Saving a promotion: head office's routes (any store or all), or a store's own (sid set). */
const savePromotion = (bid: string, sid: string | undefined, id: string | null, p: PromotionInput) =>
  sid
    ? id
      ? api.retail.updateStorePromotion(sid, id, p)
      : api.retail.createStorePromotion(sid, p)
    : id
      ? api.retail.updatePromotion(bid, id, p)
      : api.retail.createPromotion(bid, p);

/** Head office's list of every promotion (sid unset), or a store's view (sid): every-store ones are read-only there. */
function Promotions({ bid, sid }: { bid: string; sid?: string }) {
  const { currency, stores } = useSession();
  const qc = useQueryClient();
  const [editing, setEditing] = useState<Promotion | "new" | null>(null);
  const key = ["promotions", bid, sid ?? "all"];
  const list = useQuery({ queryKey: key, queryFn: () => (sid ? api.retail.storePromotions(sid) : api.retail.promotions(bid)) });
  const chain = useQuery({ queryKey: ["retailStoreChain", sid], queryFn: () => api.retail.storeChain(sid!), enabled: !!sid });
  const locked = !!sid && (chain.data?.promotionsLocked ?? true);
  const editable = (p: Promotion) => !sid || (!locked && p.storeId === sid);
  const toggle = useMutation({
    mutationFn: (p: Promotion) => savePromotion(bid, sid, p.id, { ...toInput(p), active: !p.active }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["promotions", bid] }),
  });
  const where = (p: Promotion) => (p.storeId ? stores.find((st) => st.id === p.storeId)?.name ?? "One store" : "Every store");
  return (
    <>
      <div className="section-head">
        <span className="muted">
          {sid && locked
            ? "Head office runs the promotions: this store can't add its own."
            : "The till applies active promotions by itself; coupon promotions only when the code is entered."}
        </span>
        <div className="spacer" />
        <button className="primary" disabled={locked} onClick={() => setEditing("new")}>
          + New promotion
        </button>
      </div>
      <ErrorBanner error={list.error ?? toggle.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Offer</th>
            <th>Where</th>
            <th>Applies to</th>
            <th>When</th>
            <th>Coupon</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {list.data?.map((p) => (
            <tr key={p.id} className={editable(p) ? "clickable" : ""} onClick={() => editable(p) && setEditing(p)}>
              <td className="strong">{p.name}</td>
              <td>{describe(p, currency)}</td>
              <td className="muted small">{where(p)}</td>
              <td className="muted">
                {p.kind === "bundle"
                  ? "Bundle"
                  : !p.productIds.length && !p.categoryIds.length
                    ? "Every product"
                    : [p.productIds.length && `${p.productIds.length} product${p.productIds.length === 1 ? "" : "s"}`, p.categoryIds.length && `${p.categoryIds.length} ${p.categoryIds.length === 1 ? "category" : "categories"}`]
                        .filter(Boolean)
                        .join(", ")}
              </td>
              <td className="muted small">{schedule(p)}</td>
              <td className="mono">{p.couponCode || "—"}</td>
              <td onClick={(e) => e.stopPropagation()}>
                <button
                  className={`badge clickable ${p.active ? "ok" : ""}`}
                  disabled={toggle.isPending || !editable(p)}
                  onClick={() => toggle.mutate(p)}
                >
                  {p.active ? "Active" : "Off"}
                </button>
              </td>
            </tr>
          ))}
          {list.data?.length === 0 && (
            <tr>
              <td colSpan={7} className="empty">
                No promotions yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {editing && <PromotionForm bid={bid} sid={sid} promo={editing === "new" ? null : editing} onClose={() => setEditing(null)} />}
    </>
  );
}

/** Names of products by id (for chips of saved promotions and price lists). */
function useProductNames(bid: string, ids: string[]): Record<string, string> {
  const res = useQueries({
    queries: ids.map((id) => ({
      queryKey: ["products", bid, "one", id],
      queryFn: () => api.retail.product(bid, id),
      staleTime: 5 * 60_000,
    })),
  });
  return Object.fromEntries(res.flatMap((r) => (r.data ? [[r.data.id, r.data.name]] : [])));
}

interface Slab {
  minQty: string;
  off: string;
  mode: "percent" | "amount";
}

function PromotionForm({ bid, sid, promo, onClose }: { bid: string; sid?: string; promo: Promotion | null; onClose: () => void }) {
  const { currency, stores } = useSession();
  const [storeId, setStoreId] = useState(promo?.storeId ?? "");
  const qc = useQueryClient();
  const categories = useQuery({ queryKey: ["categories", bid], queryFn: () => api.retail.categories(bid) });
  const x: PromotionParams = promo?.params ?? {};
  const [f, setF] = useState({
    name: promo?.name ?? "",
    kind: promo?.kind ?? ("discount" as PromotionKind),
    buyQty: String(x.buyQty ?? 2),
    getQty: String(x.getQty ?? 1),
    getPercent: bpsToInput(x.getPercentBps ?? 10000),
    discMode: (x.amount ? "amount" : "percent") as "percent" | "amount",
    disc: x.amount ? toMoneyInput(x.amount, currency) : x.percentBps ? bpsToInput(x.percentBps) : "",
    bundlePrice: x.price != null ? toMoneyInput(x.price, currency) : "",
    startsOn: promo?.startsOn ?? "",
    endsOn: promo?.endsOn ?? "",
    startTime: promo?.startTime ?? "",
    endTime: promo?.endTime ?? "",
    couponCode: promo?.couponCode ?? "",
    active: promo?.active ?? true,
  });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((o) => ({ ...o, [k]: v }));
  const [slabs, setSlabs] = useState<Slab[]>(
    () =>
      x.slabs?.map((s) => ({
        minQty: String(s.minQty),
        mode: s.amount ? "amount" : "percent",
        off: s.amount ? toMoneyInput(s.amount, currency) : bpsToInput(s.percentBps ?? 0),
      })) ?? [{ minQty: "3", mode: "percent", off: "5" }],
  );
  const [items, setItems] = useState<{ productId: string; qty: string }[]>(
    () => x.items?.map((i) => ({ productId: i.productId, qty: String(i.qty) })) ?? [],
  );
  const [productIds, setProductIds] = useState<string[]>(promo?.productIds ?? []);
  const [categoryIds, setCategoryIds] = useState<string[]>(promo?.categoryIds ?? []);
  const [days, setDays] = useState<number[]>(promo?.days ?? []);
  const [picked, setPicked] = useState<Record<string, string>>({});
  const saved = useProductNames(bid, [...new Set([...(promo?.productIds ?? []), ...(x.items ?? []).map((i) => i.productId)])]);
  const names = { ...saved, ...picked };
  const [err, setErr] = useState<string | null>(null);

  const done = () => {
    void qc.invalidateQueries({ queryKey: ["promotions", bid] });
    onClose();
  };
  const save = useMutation({
    mutationFn: (p: PromotionInput) => savePromotion(bid, sid, promo?.id ?? null, p),
    onSuccess: done,
  });
  const del = useMutation({
    mutationFn: () => (sid ? api.retail.deleteStorePromotion(sid, promo!.id) : api.retail.deletePromotion(bid, promo!.id)),
    onSuccess: done,
  });

  const params = (): PromotionParams | string => {
    switch (f.kind) {
      case "buy_x_get_y": {
        const buyQty = Number(f.buyQty);
        const getQty = Number(f.getQty);
        const getPercentBps = parsePercent(f.getPercent);
        if (!Number.isInteger(buyQty) || buyQty < 1 || !Number.isInteger(getQty) || getQty < 1) return "Buy and get quantities are whole numbers from 1.";
        if (!Number.isFinite(getPercentBps) || getPercentBps <= 0) return "The discount on the extra units is 1–100% (100 = free).";
        return { buyQty, getQty, getPercentBps };
      }
      case "slab": {
        const out: NonNullable<PromotionParams["slabs"]> = [];
        for (const s of slabs) {
          const minQty = parseQty(s.minQty, "kg");
          if (!Number.isFinite(minQty) || minQty <= 0) return "Each slab needs a minimum quantity.";
          if (s.mode === "percent") {
            const b = parsePercent(s.off);
            if (!Number.isFinite(b) || b <= 0) return "Each slab needs a percent off.";
            out.push({ minQty, percentBps: b });
          } else {
            const a = parseMoney(s.off, currency);
            if (!Number.isFinite(a) || a <= 0) return "Each slab needs an amount off.";
            out.push({ minQty, amount: a });
          }
        }
        if (!out.length) return "Add at least one slab.";
        return { slabs: out.sort((a, b) => a.minQty - b.minQty) };
      }
      case "discount": {
        if (f.discMode === "percent") {
          const b = parsePercent(f.disc);
          return Number.isFinite(b) && b > 0 ? { percentBps: b } : "Enter the percent off (1–100).";
        }
        const a = parseMoney(f.disc, currency);
        return Number.isFinite(a) && a > 0 ? { amount: a } : "Enter the amount off each unit.";
      }
      case "bundle": {
        const price = parseMoney(f.bundlePrice, currency);
        const its = items.map((i) => ({ productId: i.productId, qty: Number(i.qty) }));
        if (its.length < 1 || its.reduce((s, i) => s + i.qty, 0) < 2) return "A bundle needs at least two units.";
        if (its.some((i) => !Number.isInteger(i.qty) || i.qty < 1)) return "Bundle quantities are whole numbers from 1.";
        if (!Number.isFinite(price) || price < 0) return "Enter the bundle price.";
        return { items: its, price };
      }
    }
  };

  const submit = () => {
    if (!f.name.trim()) return setErr("Name the promotion.");
    const p = params();
    if (typeof p === "string") return setErr(p);
    if (f.startsOn && f.endsOn && f.endsOn < f.startsOn) return setErr("The end date is before the start date.");
    setErr(null);
    save.mutate({
      name: f.name.trim(),
      kind: f.kind,
      params: p,
      productIds: f.kind === "bundle" ? [] : productIds,
      categoryIds: f.kind === "bundle" ? [] : categoryIds,
      startsOn: f.startsOn || null,
      endsOn: f.endsOn || null,
      days: days.length === 7 ? [] : [...days].sort((a, b) => a - b),
      startTime: f.startTime || null,
      endTime: f.endTime || null,
      couponCode: f.couponCode.trim().toUpperCase(),
      active: f.active,
      storeId: sid ?? (storeId || null),
    });
  };

  const addProduct = (id: string, name: string) => {
    setPicked((n) => ({ ...n, [id]: name }));
    if (f.kind === "bundle") setItems((its) => (its.some((i) => i.productId === id) ? its : [...its, { productId: id, qty: "1" }]));
    else setProductIds((ids) => (ids.includes(id) ? ids : [...ids, id]));
  };

  return (
    <Modal
      title={promo ? `Edit ${promo.name}` : "New promotion"}
      onClose={onClose}
      wide
      footer={
        <>
          {promo && (
            <button className="danger" disabled={del.isPending} onClick={() => confirm(`Delete ${promo.name}?`) && del.mutate()}>
              Delete
            </button>
          )}
          <div className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={save.isPending} onClick={submit}>
            Save
          </button>
        </>
      }
    >
      <div className="form-grid">
        <label className="field">
          <span>Name (printed on the receipt)</span>
          <input value={f.name} onChange={(e) => set("name", e.target.value)} autoFocus />
        </label>
        <label className="field">
          <span>Kind</span>
          <select value={f.kind} onChange={(e) => set("kind", e.target.value as PromotionKind)}>
            {KINDS.map((k) => (
              <option key={k.id} value={k.id}>
                {k.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="muted small">{KINDS.find((k) => k.id === f.kind)?.help}</p>
      {!sid && stores.length > 1 && (
        <label className="field">
          <span>Where</span>
          <select value={storeId} onChange={(e) => setStoreId(e.target.value)}>
            <option value="">Every store</option>
            {stores.map((st) => (
              <option key={st.id} value={st.id}>
                Only {st.name}
              </option>
            ))}
          </select>
        </label>
      )}

      {f.kind === "buy_x_get_y" && (
        <div className="grid3">
          <label className="field">
            <span>Buy</span>
            <input inputMode="numeric" value={f.buyQty} onChange={(e) => set("buyQty", e.target.value)} />
          </label>
          <label className="field">
            <span>Get</span>
            <input inputMode="numeric" value={f.getQty} onChange={(e) => set("getQty", e.target.value)} />
          </label>
          <label className="field">
            <span>At % off (100 = free)</span>
            <input inputMode="decimal" value={f.getPercent} onChange={(e) => set("getPercent", e.target.value)} />
          </label>
        </div>
      )}
      {f.kind === "discount" && (
        <div className="form-grid">
          <label className="field">
            <span>Discount</span>
            <select value={f.discMode} onChange={(e) => set("discMode", e.target.value as "percent" | "amount")}>
              <option value="percent">Percent off</option>
              <option value="amount">Amount off each unit</option>
            </select>
          </label>
          <label className="field">
            <span>{f.discMode === "percent" ? "Percent" : `Amount (${currency})`}</span>
            <input inputMode="decimal" value={f.disc} onChange={(e) => set("disc", e.target.value)} />
          </label>
        </div>
      )}
      {f.kind === "slab" && (
        <table className="table compact">
          <thead>
            <tr>
              <th>From quantity</th>
              <th>Off each unit</th>
              <th />
              <th />
            </tr>
          </thead>
          <tbody>
            {slabs.map((s, i) => {
              const upd = (v: Partial<Slab>) => setSlabs(slabs.map((o, j) => (j === i ? { ...o, ...v } : o)));
              return (
                <tr key={i}>
                  <td>
                    <input style={{ width: 90 }} inputMode="decimal" value={s.minQty} onChange={(e) => upd({ minQty: e.target.value })} />
                  </td>
                  <td>
                    <input style={{ width: 90 }} inputMode="decimal" value={s.off} onChange={(e) => upd({ off: e.target.value })} />
                  </td>
                  <td>
                    <select value={s.mode} onChange={(e) => upd({ mode: e.target.value as Slab["mode"] })}>
                      <option value="percent">%</option>
                      <option value="amount">{currency}</option>
                    </select>
                  </td>
                  <td className="actions">
                    <button className="small danger" onClick={() => setSlabs(slabs.filter((_, j) => j !== i))}>
                      Remove
                    </button>
                  </td>
                </tr>
              );
            })}
            <tr>
              <td colSpan={4}>
                <button className="small" onClick={() => setSlabs([...slabs, { minQty: "", off: "", mode: "percent" }])}>
                  + Add slab
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      )}
      {f.kind === "bundle" && (
        <>
          <label className="field">
            <span>Bundle price ({currency})</span>
            <input inputMode="decimal" value={f.bundlePrice} onChange={(e) => set("bundlePrice", e.target.value)} />
          </label>
          <ProductSearch bid={bid} placeholder="Add a product to the bundle" onPick={(p) => addProduct(p.id, p.name)} />
          <table className="table compact" style={{ marginTop: 8 }}>
            <tbody>
              {items.map((it, i) => (
                <tr key={it.productId}>
                  <td className="strong">{names[it.productId] ?? "…"}</td>
                  <td className="num">
                    ×{" "}
                    <input
                      style={{ width: 60, textAlign: "right" }}
                      inputMode="numeric"
                      value={it.qty}
                      onChange={(e) => setItems(items.map((o, j) => (j === i ? { ...o, qty: e.target.value } : o)))}
                    />
                  </td>
                  <td className="actions">
                    <button className="small danger" onClick={() => setItems(items.filter((_, j) => j !== i))}>
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
              {items.length === 0 && (
                <tr>
                  <td colSpan={3} className="empty">
                    Add the products of the bundle.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </>
      )}

      {f.kind !== "bundle" && (
        <>
          <h3>Applies to</h3>
          <p className="muted small">Choose products and/or categories; leave both empty for every product.</p>
          <div className="chips" style={{ marginBottom: 8 }}>
            {productIds.map((id) => (
              <span key={id} className="chip">
                {names[id] ?? "…"}
                <button className="chip-x" onClick={() => setProductIds(productIds.filter((x) => x !== id))} aria-label="Remove">
                  ×
                </button>
              </span>
            ))}
            {categoryIds.map((id) => (
              <span key={id} className="chip muted">
                {categories.data?.find((c) => c.id === id)?.name ?? "…"}
                <button className="chip-x" onClick={() => setCategoryIds(categoryIds.filter((x) => x !== id))} aria-label="Remove">
                  ×
                </button>
              </span>
            ))}
          </div>
          <div className="form-grid">
            <ProductSearch bid={bid} placeholder="Add a product" onPick={(p) => addProduct(p.id, p.name)} />
            <select
              value=""
              onChange={(e) => e.target.value && !categoryIds.includes(e.target.value) && setCategoryIds([...categoryIds, e.target.value])}
            >
              <option value="">Add a category…</option>
              {categories.data?.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
        </>
      )}

      <h3>Schedule</h3>
      <div className="grid3">
        <label className="field">
          <span>From date</span>
          <input type="date" value={f.startsOn} onChange={(e) => set("startsOn", e.target.value)} />
        </label>
        <label className="field">
          <span>To date (inclusive)</span>
          <input type="date" value={f.endsOn} onChange={(e) => set("endsOn", e.target.value)} />
        </label>
        <div />
        <label className="field">
          <span>From time</span>
          <input type="time" value={f.startTime} onChange={(e) => set("startTime", e.target.value)} />
        </label>
        <label className="field">
          <span>To time</span>
          <input type="time" value={f.endTime} onChange={(e) => set("endTime", e.target.value)} />
        </label>
      </div>
      <div className="row" style={{ marginBottom: 12 }}>
        <span className="muted small">Days (none = every day):</span>
        {DAYS.map((d, i) => (
          <label key={d} className="check">
            <input
              type="checkbox"
              checked={days.includes(i)}
              onChange={(e) => setDays(e.target.checked ? [...days, i] : days.filter((x) => x !== i))}
            />
            {d}
          </label>
        ))}
      </div>
      <div className="form-grid">
        <label className="field">
          <span>Coupon code (optional: only applies when entered at the till)</span>
          <input className="mono" value={f.couponCode} onChange={(e) => set("couponCode", e.target.value)} />
        </label>
        <label className="check">
          <input type="checkbox" checked={f.active} onChange={(e) => set("active", e.target.checked)} />
          Active
        </label>
      </div>
      {err && <div className="banner error">{err}</div>}
      <ErrorBanner error={save.error ?? del.error} />
    </Modal>
  );
}

// ---------- Price lists ----------

function PriceLists({ bid }: { bid: string }) {
  const { currency } = useSession();
  const [editing, setEditing] = useState<PriceList | "new" | null>(null);
  const [picking, setPicking] = useState(false);
  const [customer, setCustomer] = useState<Customer | null>(null);
  const lists = useQuery({ queryKey: ["priceLists", bid], queryFn: () => api.retail.priceLists(bid) });
  return (
    <>
      <div className="section-head">
        <span className="muted">A customer on a price list pays its prices for the products on it.</span>
        <div className="spacer" />
        <button onClick={() => setPicking(true)}>Customer's price list…</button>
        <button className="primary" onClick={() => setEditing("new")}>
          + New price list
        </button>
      </div>
      <ErrorBanner error={lists.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Name</th>
            <th className="num">Products</th>
            <th>Examples</th>
          </tr>
        </thead>
        <tbody>
          {lists.data?.map((l) => (
            <tr key={l.id} className="clickable" onClick={() => setEditing(l)}>
              <td className="strong">{l.name}</td>
              <td className="num">{l.items.length}</td>
              <td className="muted small">
                {l.items
                  .slice(0, 3)
                  .map((i) => `${i.name} ${money(i.price, currency)}`)
                  .join(" · ")}
              </td>
            </tr>
          ))}
          {lists.data?.length === 0 && (
            <tr>
              <td colSpan={3} className="empty">
                No price lists yet (wholesale, staff…).
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {editing && <PriceListForm bid={bid} list={editing === "new" ? null : editing} onClose={() => setEditing(null)} />}
      {picking && (
        <CustomerPicker
          onClose={() => setPicking(false)}
          onPick={(c) => {
            setPicking(false);
            setCustomer(c);
          }}
        />
      )}
      {customer && <AssignDialog bid={bid} customer={customer} lists={lists.data ?? []} onClose={() => setCustomer(null)} />}
    </>
  );
}

function PriceListForm({ bid, list, onClose }: { bid: string; list: PriceList | null; onClose: () => void }) {
  const { currency } = useSession();
  const qc = useQueryClient();
  const [name, setName] = useState(list?.name ?? "");
  const [items, setItems] = useState(
    () => list?.items.map((i) => ({ productId: i.productId, name: i.name, price: toMoneyInput(i.price, currency), normal: null as number | null })) ?? [],
  );
  const [err, setErr] = useState<string | null>(null);
  const done = () => {
    void qc.invalidateQueries({ queryKey: ["priceLists", bid] });
    onClose();
  };
  const save = useMutation({
    mutationFn: (l: { name: string; items: { productId: string; price: number }[] }) =>
      list ? api.retail.updatePriceList(bid, list.id, l) : api.retail.createPriceList(bid, l),
    onSuccess: done,
  });
  const del = useMutation({ mutationFn: () => api.retail.deletePriceList(bid, list!.id), onSuccess: done });
  const submit = () => {
    if (!name.trim()) return setErr("Name the price list.");
    const out = items.map((i) => ({ productId: i.productId, price: parseMoney(i.price, currency) }));
    const bad = out.findIndex((i) => !Number.isFinite(i.price) || i.price < 0);
    if (bad >= 0) return setErr(`Enter a valid price for ${items[bad].name}.`);
    setErr(null);
    save.mutate({ name: name.trim(), items: out });
  };
  return (
    <Modal
      title={list ? `Edit ${list.name}` : "New price list"}
      onClose={onClose}
      wide
      footer={
        <>
          {list && (
            <button className="danger" disabled={del.isPending} onClick={() => confirm(`Delete ${list.name}? Its customers go back to normal prices.`) && del.mutate()}>
              Delete
            </button>
          )}
          <div className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={save.isPending} onClick={submit}>
            Save
          </button>
        </>
      }
    >
      <label className="field">
        <span>Name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Wholesale" autoFocus />
      </label>
      <ProductSearch
        bid={bid}
        onPick={(p) =>
          !items.some((i) => i.productId === p.id) &&
          setItems([...items, { productId: p.id, name: p.name, price: toMoneyInput(p.price, currency), normal: p.price }])
        }
      />
      <table className="table compact" style={{ marginTop: 12 }}>
        <thead>
          <tr>
            <th>Product</th>
            <th className="num">Price on this list ({currency})</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {items.map((it, i) => (
            <tr key={it.productId}>
              <td className="strong">
                {it.name}
                {it.normal != null && <span className="muted small"> (normally {money(it.normal, currency)})</span>}
              </td>
              <td className="num">
                <input
                  style={{ width: 110, textAlign: "right" }}
                  inputMode="decimal"
                  value={it.price}
                  onChange={(e) => setItems(items.map((o, j) => (j === i ? { ...o, price: e.target.value } : o)))}
                />
              </td>
              <td className="actions">
                <button className="small danger" onClick={() => setItems(items.filter((_, j) => j !== i))}>
                  Remove
                </button>
              </td>
            </tr>
          ))}
          {items.length === 0 && (
            <tr>
              <td colSpan={3} className="empty">
                Add products and their price on this list.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {err && <div className="banner error">{err}</div>}
      <ErrorBanner error={save.error ?? del.error} />
    </Modal>
  );
}

function AssignDialog({ bid, customer, lists, onClose }: { bid: string; customer: Customer; lists: PriceList[]; onClose: () => void }) {
  const current = useQuery({
    queryKey: ["customerPriceList", bid, customer.id],
    queryFn: () => api.retail.customerPriceList(bid, customer.id),
  });
  const [choice, setChoice] = useState<string | null>(null);
  const value = choice ?? current.data?.priceListId ?? "";
  const save = useMutation({
    mutationFn: () => api.retail.setCustomerPriceList(bid, customer.id, value || null),
    onSuccess: onClose,
  });
  return (
    <Modal
      title={`Price list — ${customer.name}`}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={save.isPending || current.isLoading} onClick={() => save.mutate()}>
            Save
          </button>
        </>
      }
    >
      <label className="field">
        <span>Buys at</span>
        <select value={value} onChange={(e) => setChoice(e.target.value)} disabled={current.isLoading}>
          <option value="">Normal prices</option>
          {lists.map((l) => (
            <option key={l.id} value={l.id}>
              {l.name}
            </option>
          ))}
        </select>
      </label>
      <ErrorBanner error={current.error ?? save.error} />
    </Modal>
  );
}
