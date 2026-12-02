import {
  parseMoney,
  toMoneyInput,
  type FoodType,
  type Ingredient,
  type IngredientInput,
  type IngredientUnit,
  type MenuCategory,
  type MenuItem,
  type MenuItemInput,
  type SalesChannel,
  type TaxRate,
} from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner, LimitNotice, UsageBadge } from "../../components/Notices";
import { api } from "../../lib/api";
import { pct, qty, roundQty } from "../../lib/format";
import { FOOD_TYPES, FoodDot, pctToBps, useOutlet } from "./common";
import { ChannelChecks, channelsText, HoursFields, hoursOk, IngredientSelect, posQty, rateBps, TaxRateSelect, useTaxRates } from "./menuForm";

const LIMIT_KEY = "restaurant.menu_items";
const UNITS: IngredientUnit[] = ["g", "kg", "ml", "l", "each"];
const STATIONS = ["kitchen", "bar"];
type Tab = "dishes" | "categories" | "ingredients";

/** Food cost of one portion: Σ quantity × the ingredient's cost per unit (minor units). */
export function foodCost(recipe: { ingredientId: string; quantity: number }[], byId: Map<string, Ingredient>): number {
  return Math.round(recipe.reduce((s, r) => s + r.quantity * (byId.get(r.ingredientId)?.cost ?? 0), 0));
}

/** Food cost as a share of the price before tax (prices may include it). */
export function foodCostPct(cost: number, price: number, taxRateBps: number, pricesIncludeTax: boolean): number | null {
  const net = pricesIncludeTax ? (price * 10000) / (10000 + taxRateBps) : price;
  return net > 0 ? Math.round((cost / net) * 10000) : null;
}

/** A dish's food cost: its recipe, or for a combo its parts' recipes × quantity. */
function itemCost(it: MenuItem, byIng: Map<string, Ingredient>, byItem: Map<string, MenuItem>): number | null {
  if (it.kind === "combo") {
    const parts = it.comboParts.map((p) => byItem.get(p.itemId));
    if (!parts.length || parts.some((p) => !p?.recipe.length)) return null;
    return it.comboParts.reduce((s, p) => s + p.quantity * foodCost(byItem.get(p.itemId)!.recipe, byIng), 0);
  }
  return it.recipe.length ? foodCost(it.recipe, byIng) : null;
}

/** The rate (bps) a dish is taxed at: its core tax rate's, else its own %. */
function effectiveBps(it: { taxRateId: string | null; taxRateBps: number }, rates: Map<string, TaxRate>): number {
  const r = it.taxRateId ? rates.get(it.taxRateId) : undefined;
  return r ? rateBps(r) : it.taxRateBps;
}

/** Owners/admins: the business-wide menu (dishes with recipes), categories and ingredients. */
export function MenuPage() {
  const [tab, setTab] = useState<Tab>("dishes");
  const { business } = useOutlet();
  return (
    <div className="page">
      <div className="page-head">
        <h1>Menu & recipes</h1>
        {business && <UsageBadge business={business} limit={LIMIT_KEY} />}
      </div>
      {business && <LimitNotice business={business} limit={LIMIT_KEY} />}
      <div className="seg" style={{ marginBottom: 12 }}>
        {(["dishes", "categories", "ingredients"] as Tab[]).map((t) => (
          <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
            {t.charAt(0).toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>
      {tab === "dishes" && <Dishes />}
      {tab === "categories" && <Categories />}
      {tab === "ingredients" && <Ingredients />}
    </div>
  );
}

function useMenuData() {
  const { bid } = useOutlet();
  const items = useQuery({ queryKey: ["restaurant", "items", bid], queryFn: () => api.restaurant.items(bid), enabled: !!bid });
  const cats = useQuery({ queryKey: ["restaurant", "categories", bid], queryFn: () => api.restaurant.categories(bid), enabled: !!bid });
  const ings = useQuery({ queryKey: ["restaurant", "ingredients", bid], queryFn: () => api.restaurant.ingredients(bid), enabled: !!bid });
  return { items, cats, ings };
}

function Dishes() {
  const { bid, m, pricesIncludeTax } = useOutlet();
  const { items, cats, ings } = useMenuData();
  const rates = useTaxRates(bid);
  const [q, setQ] = useState("");
  const [cat, setCat] = useState("");
  const [edit, setEdit] = useState<MenuItem | "new" | null>(null);
  const byIng = useMemo(() => new Map((ings.data ?? []).map((g) => [g.id, g])), [ings.data]);
  const byItem = useMemo(() => new Map((items.data ?? []).map((i) => [i.id, i])), [items.data]);
  const byRate = useMemo(() => new Map((rates.data ?? []).map((r) => [r.id, r])), [rates.data]);
  const catName = useMemo(() => new Map((cats.data ?? []).map((c) => [c.id, c.name])), [cats.data]);
  const s = q.trim().toLowerCase();
  const list = (items.data ?? []).filter(
    (i) => (!cat || (i.categoryId ?? "") === cat) && (!s || i.name.toLowerCase().includes(s) || i.shortCode.toLowerCase().startsWith(s)),
  );
  return (
    <section>
      <div className="filters">
        <input className="search" placeholder="Search dishes or codes" value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={cat} onChange={(e) => setCat(e.target.value)} aria-label="Category">
          <option value="">All categories</option>
          {cats.data?.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <div className="spacer" />
        <button className="primary" onClick={() => setEdit("new")}>
          + New dish
        </button>
      </div>
      <ErrorBanner error={items.error ?? cats.error ?? ings.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Dish</th>
            <th>Code</th>
            <th>Category</th>
            <th>Station</th>
            <th className="num">Price</th>
            <th>Tax</th>
            <th>Tax code</th>
            <th className="num">Food cost</th>
            <th className="num">Cost %</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.map((it) => {
            const cost = itemCost(it, byIng, byItem);
            const bps = effectiveBps(it, byRate);
            const share = cost != null ? foodCostPct(cost, it.price, bps, pricesIncludeTax) : null;
            const rate = it.taxRateId ? byRate.get(it.taxRateId) : undefined;
            return (
              <tr key={it.id} className={`clickable${it.active ? "" : " muted"}`} onClick={() => setEdit(it)}>
                <td className="strong">
                  <FoodDot type={it.foodType} /> {it.name}
                  {it.kind === "combo" && <span className="badge small">combo · {it.comboParts.length}</span>}
                  {it.variants.length > 0 && <span className="badge small">{it.variants.length} variants</span>}
                  {it.addonGroups.length > 0 && <span className="badge small">add-ons</span>}
                  {!it.active && <span className="badge small">inactive</span>}
                </td>
                <td className="mono">{it.shortCode}</td>
                <td>{it.categoryId ? catName.get(it.categoryId) : "—"}</td>
                <td>{it.station}</td>
                <td className="num">{m(it.price)}</td>
                <td>{rate ? rate.name : pct(it.taxRateBps)}</td>
                <td className="mono">{it.taxCode || <span className="muted">—</span>}</td>
                <td className="num">{cost != null ? m(cost) : <span className="muted">no recipe</span>}</td>
                <td className={`num ${share != null && share > 3500 ? "warn-text" : ""}`}>{share != null ? pct(share) : "—"}</td>
                <td className="actions">
                  <button className="small">Edit</button>
                </td>
              </tr>
            );
          })}
          {items.data && list.length === 0 && (
            <tr>
              <td colSpan={10} className="empty">
                {items.data.length ? "No dishes match." : "No dishes yet. Add the first one."}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {edit && (
        <DishEditor
          item={edit === "new" ? null : edit}
          items={items.data ?? []}
          categories={cats.data ?? []}
          ingredients={ings.data ?? []}
          rates={rates.data ?? []}
          onClose={() => setEdit(null)}
        />
      )}
    </section>
  );
}

type RecipeRow = { ingredientId: string; quantity: string };
type VariantRow = { id?: string; name: string; price: string; scale: string };
type AddonRow = { id?: string; name: string; price: string };
type GroupRow = { id?: string; name: string; min: string; max: string; addons: AddonRow[] };
type PartRow = { itemId: string; quantity: string };

/** Integer text in [lo, hi], else NaN. */
const intIn = (t: string, lo: number, hi: number) => {
  const n = Number(t);
  return t.trim() !== "" && Number.isInteger(n) && n >= lo && n <= hi ? n : NaN;
};

function DishEditor({
  item,
  items,
  categories,
  ingredients,
  rates,
  onClose,
}: {
  item: MenuItem | null;
  items: MenuItem[];
  categories: MenuCategory[];
  ingredients: Ingredient[];
  rates: TaxRate[];
  onClose: () => void;
}) {
  const { bid, m, currency, pricesIncludeTax, reloadMe } = useOutlet();
  const qc = useQueryClient();
  const money = (minor: number) => toMoneyInput(minor, currency);
  const [name, setName] = useState(item?.name ?? "");
  const [code, setCode] = useState(item?.shortCode ?? "");
  const [desc, setDesc] = useState(item?.description ?? "");
  const [categoryId, setCategoryId] = useState(item?.categoryId ?? "");
  const [price, setPrice] = useState(item ? money(item.price) : "");
  const [taxRateId, setTaxRateId] = useState(item?.taxRateId ?? "");
  const [taxPct, setTaxPct] = useState(item ? String(item.taxRateBps / 100) : "5");
  const [taxCode, setTaxCode] = useState(item?.taxCode ?? "");
  const [packaging, setPackaging] = useState(item?.packagingCharge ? money(item.packagingCharge) : "");
  const [food, setFood] = useState<FoodType>(item?.foodType ?? "veg");
  const [kind, setKind] = useState<"dish" | "combo">(item?.kind ?? "dish");
  const initialStation = item?.station ?? "kitchen";
  const [stationSel, setStationSel] = useState(STATIONS.includes(initialStation) ? initialStation : "custom");
  const [customStation, setCustomStation] = useState(STATIONS.includes(initialStation) ? "" : initialStation);
  const [active, setActive] = useState(item?.active ?? true);
  const [channels, setChannels] = useState<SalesChannel[]>(item?.channels ?? []);
  const [from, setFrom] = useState(item?.availableFrom ?? "");
  const [to, setTo] = useState(item?.availableTo ?? "");
  const [recipe, setRecipe] = useState<RecipeRow[]>(item?.recipe.map((r) => ({ ingredientId: r.ingredientId, quantity: String(r.quantity) })) ?? []);
  const [variants, setVariants] = useState<VariantRow[]>(
    item?.variants.map((v) => ({ id: v.id, name: v.name, price: money(v.price), scale: String(v.recipeScale) })) ?? [],
  );
  const [groups, setGroups] = useState<GroupRow[]>(
    item?.addonGroups.map((g) => ({
      id: g.id,
      name: g.name,
      min: String(g.minSelect),
      max: String(g.maxSelect),
      addons: g.addons.map((a) => ({ id: a.id, name: a.name, price: money(a.price) })),
    })) ?? [],
  );
  const [parts, setParts] = useState<PartRow[]>(item?.comboParts.map((p) => ({ itemId: p.itemId, quantity: String(p.quantity) })) ?? []);

  const byIng = useMemo(() => new Map(ingredients.map((g) => [g.id, g])), [ingredients]);
  const byItem = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);
  const dishes = items.filter((i) => i.kind === "dish" && i.active && i.id !== item?.id);
  const priceMinor = parseMoney(price, currency);
  const packMinor = packaging.trim() ? parseMoney(packaging, currency) : 0;
  const taxBps = pctToBps(taxPct);
  const rate = rates.find((r) => r.id === taxRateId);
  const shareBps = rate ? rateBps(rate) : Number.isFinite(taxBps) ? taxBps : 0;
  const station = stationSel === "custom" ? customStation.trim().toLowerCase() : stationSel;
  const combo = kind === "combo";

  const rows = recipe.map((r) => ({ ingredientId: r.ingredientId, quantity: roundQty(Number(r.quantity)) }));
  const rowsOk = rows.every((r) => r.ingredientId && Number.isFinite(r.quantity) && r.quantity > 0);
  const vOut = variants.map((v) => ({ id: v.id, name: v.name.trim(), price: parseMoney(v.price, currency), recipeScale: posQty(v.scale || "1") }));
  const vNames = new Set(vOut.map((v) => v.name.toLowerCase()));
  const variantsOk = vNames.size === vOut.length && vOut.every((v) => v.name && Number.isFinite(v.price) && v.price >= 0 && Number.isFinite(v.recipeScale));
  const gOut = groups.map((g) => ({
    id: g.id,
    name: g.name.trim(),
    minSelect: intIn(g.min, 0, 30),
    maxSelect: intIn(g.max, 1, 30),
    addons: g.addons.map((a) => ({ id: a.id, name: a.name.trim(), price: parseMoney(a.price || "0", currency) })),
  }));
  const groupsOk = gOut.every(
    (g) =>
      g.name &&
      g.addons.length > 0 &&
      g.addons.every((a) => a.name && Number.isFinite(a.price) && a.price >= 0) &&
      Number.isFinite(g.minSelect) &&
      Number.isFinite(g.maxSelect) &&
      g.minSelect <= g.maxSelect &&
      g.maxSelect <= g.addons.length,
  );
  const pOut = parts.map((p) => ({ itemId: p.itemId, quantity: posQty(p.quantity) }));
  const partsOk = !combo || (pOut.length >= 2 && pOut.length <= 20 && pOut.every((p) => p.itemId && Number.isFinite(p.quantity)));

  const cost = combo
    ? partsOk
      ? pOut.reduce((s, p) => s + p.quantity * foodCost(byItem.get(p.itemId)?.recipe ?? [], byIng), 0)
      : 0
    : rowsOk
      ? foodCost(rows, byIng)
      : 0;
  const hasCost = combo ? partsOk && pOut.every((p) => byItem.get(p.itemId)?.recipe.length) : rows.length > 0 && rowsOk;
  const share = hasCost && Number.isFinite(priceMinor) ? foodCostPct(cost, priceMinor, shareBps, pricesIncludeTax) : null;
  const valid =
    name.trim() &&
    Number.isFinite(priceMinor) &&
    priceMinor >= 0 &&
    (taxRateId || Number.isFinite(taxBps)) &&
    Number.isFinite(packMinor) &&
    packMinor >= 0 &&
    station &&
    hoursOk(from, to) &&
    (combo ? partsOk : rowsOk && variantsOk) &&
    groupsOk;

  const done = () => {
    void qc.invalidateQueries({ queryKey: ["restaurant"] });
    void reloadMe(); // plan usage (active dishes)
    onClose();
  };
  const save = useMutation({
    mutationFn: () => {
      // Every field goes back: the server replaces channels, hours, variants, add-ons and parts with what it gets.
      const body: MenuItemInput = {
        name: name.trim(),
        shortCode: code.trim().toUpperCase(),
        description: desc.trim(),
        categoryId: categoryId || null,
        price: priceMinor,
        taxRateId,
        // Kept as the fallback when a tax rate is chosen.
        ...(Number.isFinite(taxBps) ? { taxRateBps: taxBps } : {}),
        taxCode: taxCode.trim(),
        packagingCharge: packMinor,
        foodType: food,
        station,
        kind,
        channels,
        availableFrom: from || null,
        availableTo: to || null,
        active,
        recipe: combo ? [] : rows,
        variants: combo ? [] : vOut,
        addonGroups: gOut,
        comboParts: combo ? pOut : [],
      };
      return item ? api.restaurant.updateItem(bid, item.id, body) : api.restaurant.createItem(bid, body);
    },
    onSuccess: done,
  });
  const remove = useMutation({ mutationFn: () => api.restaurant.deleteItem(bid, item!.id), onSuccess: done });
  const setGroup = (i: number, g: Partial<GroupRow>) => setGroups((cur) => cur.map((x, j) => (j === i ? { ...x, ...g } : x)));

  return (
    <Modal
      title={item ? `Edit ${item.name}` : "New dish"}
      onClose={onClose}
      wide
      footer={
        <>
          {item && (
            <button className="danger" disabled={remove.isPending} onClick={() => confirm(`Remove ${item.name} from the menu?`) && remove.mutate()}>
              Remove
            </button>
          )}
          <div className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!valid || save.isPending} onClick={() => save.mutate()} data-testid="dish-save">
            Save
          </button>
        </>
      }
    >
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) save.mutate();
        }}
      >
        <label className="field">
          <span>Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} autoFocus maxLength={120} name="name" />
        </label>
        <label className="field">
          <span>Short code (for quick entry, e.g. CB)</span>
          <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} maxLength={10} className="mono" name="shortCode" />
        </label>
        <label className="field">
          <span>Category</span>
          <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            <option value="">— none —</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <div className="field">
          <span>Type</span>
          <div className="seg">
            {FOOD_TYPES.map((f) => (
              <button type="button" key={f.id} className={food === f.id ? "active" : ""} onClick={() => setFood(f.id)}>
                <FoodDot type={f.id} /> {f.label}
              </button>
            ))}
          </div>
        </div>
        <div className="field">
          <span>Kind</span>
          <div className="seg">
            <button type="button" className={!combo ? "active" : ""} onClick={() => setKind("dish")}>
              Dish
            </button>
            <button type="button" className={combo ? "active" : ""} onClick={() => setKind("combo")}>
              Combo
            </button>
          </div>
        </div>
        <label className="field">
          <span>Price{pricesIncludeTax ? " (incl. tax)" : " (before tax)"}</span>
          <input value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal" className={Number.isFinite(priceMinor) || !price ? "" : "invalid"} name="price" />
        </label>
        <label className="field">
          <span>Tax rate</span>
          <TaxRateSelect rates={rates} value={taxRateId} onChange={setTaxRateId} none="None (use %)" />
        </label>
        {taxRateId ? (
          <div className="field">
            <span>Components</span>
            <span className="muted">{rate ? rate.components.map((c) => `${c.name} ${pct(c.rateBps)}`).join(" + ") || "0%" : ""}</span>
          </div>
        ) : (
          <label className="field">
            <span>Tax %</span>
            <input value={taxPct} onChange={(e) => setTaxPct(e.target.value)} inputMode="decimal" className={Number.isFinite(taxBps) ? "" : "invalid"} name="gst" />
          </label>
        )}
        <label className="field">
          <span>Tax code (optional)</span>
          <input value={taxCode} onChange={(e) => setTaxCode(e.target.value)} maxLength={20} className="mono" />
        </label>
        <label className="field">
          <span>Packaging charge per portion (takeaway, delivery)</span>
          <input value={packaging} onChange={(e) => setPackaging(e.target.value)} inputMode="decimal" placeholder="0" className={Number.isFinite(packMinor) ? "" : "invalid"} />
        </label>
        <div className="field">
          <span>Station (KOTs are split by station)</span>
          <div className="row">
            <select value={stationSel} onChange={(e) => setStationSel(e.target.value)}>
              <option value="kitchen">Kitchen</option>
              <option value="bar">Bar</option>
              <option value="custom">Other…</option>
            </select>
            {stationSel === "custom" && <input value={customStation} onChange={(e) => setCustomStation(e.target.value)} placeholder="e.g. tandoor" maxLength={30} />}
          </div>
        </div>
        <ChannelChecks value={channels} onChange={setChannels} />
        <HoursFields
          from={from}
          to={to}
          onChange={(f, t) => {
            setFrom(f);
            setTo(t);
          }}
        />
        <label className="check">
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
          On the menu (active)
        </label>
        <label className="field span2">
          <span>Description (optional; shown online)</span>
          <input value={desc} onChange={(e) => setDesc(e.target.value)} maxLength={500} />
        </label>

        {combo ? (
          <div className="span2">
            <h3>Dishes in the combo</h3>
            <p className="muted small">2–20 dishes. The KOT lists them and their recipes use stock. A combo has one price (no variants).</p>
            <table className="table compact">
              <thead>
                <tr>
                  <th>Dish</th>
                  <th className="num">Quantity</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {parts.map((p, i) => (
                  <tr key={i}>
                    <td>
                      <select value={p.itemId} onChange={(e) => setParts((cur) => cur.map((x, j) => (j === i ? { ...x, itemId: e.target.value } : x)))} aria-label="Dish">
                        <option value="">— choose —</option>
                        {dishes.map((d) => (
                          <option key={d.id} value={d.id} disabled={d.id !== p.itemId && parts.some((x) => x.itemId === d.id)}>
                            {d.name}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="num">
                      <input
                        className={`qty-input${p.quantity && !Number.isFinite(posQty(p.quantity)) ? " invalid" : ""}`}
                        inputMode="decimal"
                        value={p.quantity}
                        onChange={(e) => setParts((cur) => cur.map((x, j) => (j === i ? { ...x, quantity: e.target.value } : x)))}
                        aria-label="Quantity"
                      />
                    </td>
                    <td>
                      <button type="button" className="icon-btn" onClick={() => setParts((cur) => cur.filter((_, j) => j !== i))} aria-label="Remove dish">
                        ×
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="row" style={{ marginTop: 8 }}>
              <button type="button" className="small" disabled={parts.length >= 20 || !dishes.length} onClick={() => setParts((cur) => [...cur, { itemId: "", quantity: "1" }])}>
                + Dish
              </button>
              {parts.length < 2 && <span className="muted small">Add at least 2 dishes.</span>}
              <div className="spacer" />
              {hasCost && (
                <span>
                  Food cost <strong>{m(Math.round(cost))}</strong>
                  {share != null && <span className={`badge ${share > 3500 ? "warn" : "ok"}`}>{pct(share)} of price</span>}
                </span>
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="span2">
              <h3>Recipe (per portion)</h3>
              <p className="muted small">Sending a KOT uses these ingredients from the outlet's stock; a dish runs out when one of them does. No recipe = stock not tracked.</p>
              <RecipeTable rows={recipe} setRows={setRecipe} ingredients={ingredients} perLabel="Quantity per portion" />
              <div className="row" style={{ marginTop: 8 }}>
                <span />
                <div className="spacer" />
                {recipe.length > 0 && (
                  <span>
                    Food cost per portion <strong>{m(cost)}</strong>
                    {share != null && <span className={`badge ${share > 3500 ? "warn" : "ok"}`}>{pct(share)} of price</span>}
                  </span>
                )}
              </div>
            </div>
            <div className="span2">
              <h3>Variants</h3>
              <p className="muted small">Ways the dish is sold at their own price (half / full, sizes). Recipe scale 0.5 uses half the recipe. None = sold at the price above.</p>
              {variants.length > 0 && (
                <table className="table compact">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th className="num">Price</th>
                      <th className="num">Recipe scale</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {variants.map((v, i) => {
                      const set = (p: Partial<VariantRow>) => setVariants((cur) => cur.map((x, j) => (j === i ? { ...x, ...p } : x)));
                      return (
                        <tr key={v.id ?? `n${i}`}>
                          <td>
                            <input value={v.name} onChange={(e) => set({ name: e.target.value })} maxLength={60} placeholder="Half" aria-label="Variant name" />
                          </td>
                          <td className="num">
                            <input className={`qty-input${v.price && !Number.isFinite(parseMoney(v.price, currency)) ? " invalid" : ""}`} inputMode="decimal" value={v.price} onChange={(e) => set({ price: e.target.value })} aria-label="Variant price" />
                          </td>
                          <td className="num">
                            <input className={`qty-input${v.scale && !Number.isFinite(posQty(v.scale)) ? " invalid" : ""}`} inputMode="decimal" value={v.scale} onChange={(e) => set({ scale: e.target.value })} aria-label="Recipe scale" />
                          </td>
                          <td>
                            <button type="button" className="icon-btn" onClick={() => setVariants((cur) => cur.filter((_, j) => j !== i))} aria-label="Remove variant">
                              ×
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
              <button type="button" className="small" disabled={variants.length >= 20} onClick={() => setVariants((cur) => [...cur, { name: "", price: price, scale: "1" }])}>
                + Variant
              </button>
            </div>
          </>
        )}

        <div className="span2">
          <h3>Add-on groups</h3>
          <p className="muted small">Choices on the dish (extra cheese, choice of bread): guests pick at least min and at most max of the add-ons.</p>
          {groups.map((g, i) => (
            <div key={g.id ?? `n${i}`} className="panel" style={{ marginBottom: 8 }}>
              <div className="row">
                <input className="grow" value={g.name} onChange={(e) => setGroup(i, { name: e.target.value })} maxLength={60} placeholder="Group name, e.g. Extras" aria-label="Group name" />
                <label className="row small">
                  Min
                  <input className="qty-input" inputMode="numeric" value={g.min} onChange={(e) => setGroup(i, { min: e.target.value })} aria-label="Min" />
                </label>
                <label className="row small">
                  Max
                  <input className="qty-input" inputMode="numeric" value={g.max} onChange={(e) => setGroup(i, { max: e.target.value })} aria-label="Max" />
                </label>
                <button type="button" className="icon-btn" onClick={() => setGroups((cur) => cur.filter((_, j) => j !== i))} aria-label="Remove group">
                  ×
                </button>
              </div>
              <table className="table compact">
                <tbody>
                  {g.addons.map((a, k) => {
                    const setA = (p: Partial<AddonRow>) => setGroup(i, { addons: g.addons.map((x, j) => (j === k ? { ...x, ...p } : x)) });
                    return (
                      <tr key={a.id ?? `n${k}`}>
                        <td>
                          <input value={a.name} onChange={(e) => setA({ name: e.target.value })} maxLength={60} placeholder="Add-on" aria-label="Add-on name" />
                        </td>
                        <td className="num">
                          <input className={`qty-input${a.price && !Number.isFinite(parseMoney(a.price, currency)) ? " invalid" : ""}`} inputMode="decimal" value={a.price} onChange={(e) => setA({ price: e.target.value })} placeholder="0" aria-label="Add-on price" />
                        </td>
                        <td>
                          <button type="button" className="icon-btn" onClick={() => setGroup(i, { addons: g.addons.filter((_, j) => j !== k) })} aria-label="Remove add-on">
                            ×
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <button type="button" className="small" disabled={g.addons.length >= 30} onClick={() => setGroup(i, { addons: [...g.addons, { name: "", price: "" }] })}>
                + Add-on
              </button>
              {g.addons.length > 0 && !(Number(g.min) <= Number(g.max) && Number(g.max) <= g.addons.length) && (
                <span className="error-text small"> 0 ≤ min ≤ max ≤ {g.addons.length} (the number of add-ons)</span>
              )}
            </div>
          ))}
          <button type="button" className="small" disabled={groups.length >= 10} onClick={() => setGroups((cur) => [...cur, { name: "", min: "0", max: "1", addons: [{ name: "", price: "" }] }])}>
            + Add-on group
          </button>
        </div>
        <button type="submit" hidden />
        <div className="span2">
          <ErrorBanner error={save.error ?? remove.error} />
        </div>
      </form>
    </Modal>
  );
}

/** Ingredient lines with a quantity each (a dish's recipe, a prep item's batch recipe) and their cost. */
function RecipeTable({
  rows,
  setRows,
  ingredients,
  perLabel,
}: {
  rows: RecipeRow[];
  setRows: (f: (cur: RecipeRow[]) => RecipeRow[]) => void;
  ingredients: Ingredient[];
  perLabel: string;
}) {
  const { m } = useOutlet();
  const byIng = useMemo(() => new Map(ingredients.map((g) => [g.id, g])), [ingredients]);
  const taken = rows.map((r) => r.ingredientId);
  return (
    <>
      <table className="table compact">
        <thead>
          <tr>
            <th>Ingredient</th>
            <th className="num">Quantity</th>
            <th>Unit</th>
            <th className="num">Cost</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const g = byIng.get(r.ingredientId);
            const q = Number(r.quantity);
            return (
              <tr key={i}>
                <td>
                  <IngredientSelect
                    ingredients={ingredients}
                    value={r.ingredientId}
                    taken={taken}
                    onChange={(id) => setRows((cur) => cur.map((x, j) => (j === i ? { ...x, ingredientId: id } : x)))}
                  />
                </td>
                <td className="num">
                  <input
                    className={`qty-input${r.quantity && !(q > 0) ? " invalid" : ""}`}
                    inputMode="decimal"
                    value={r.quantity}
                    onChange={(e) => setRows((cur) => cur.map((x, j) => (j === i ? { ...x, quantity: e.target.value } : x)))}
                    aria-label={perLabel}
                  />
                </td>
                <td className="muted">{g?.unit ?? ""}</td>
                <td className="num">{g && q > 0 ? m(Math.round(q * g.cost)) : "—"}</td>
                <td>
                  <button type="button" className="icon-btn" onClick={() => setRows((cur) => cur.filter((_, j) => j !== i))} aria-label="Remove ingredient">
                    ×
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="row" style={{ marginTop: 8 }}>
        <button type="button" className="small" onClick={() => setRows((cur) => [...cur, { ingredientId: "", quantity: "" }])} disabled={!ingredients.length || rows.length >= 50}>
          + Ingredient
        </button>
        {!ingredients.length && <span className="muted small">Add ingredients first (Ingredients tab).</span>}
      </div>
    </>
  );
}

function Categories() {
  const { bid } = useOutlet();
  const qc = useQueryClient();
  const { cats, items } = useMenuData();
  const [name, setName] = useState("");
  const [edit, setEdit] = useState<MenuCategory | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["restaurant", "categories", bid] });
  const add = useMutation({
    mutationFn: () => api.restaurant.createCategory(bid, { name: name.trim(), position: cats.data?.length ?? 0 }),
    onSuccess: () => {
      setName("");
      refresh();
    },
  });
  // The server replaces channels and hours too, so the whole category goes back.
  const update = useMutation({
    mutationFn: (c: MenuCategory) =>
      api.restaurant.updateCategory(bid, c.id, { name: c.name, position: c.position, channels: c.channels, availableFrom: c.availableFrom, availableTo: c.availableTo }),
    onSuccess: refresh,
  });
  const remove = useMutation({ mutationFn: (id: string) => api.restaurant.deleteCategory(bid, id), onSuccess: refresh });
  const count = (id: string) => items.data?.filter((i) => i.categoryId === id).length ?? 0;
  const list = cats.data ?? [];
  const swap = (i: number, j: number) => {
    const a = list[i];
    const b = list[j];
    if (!a || !b) return;
    update.mutate({ ...a, position: j });
    update.mutate({ ...b, position: i });
  };
  return (
    <section className="panel narrow">
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) add.mutate();
        }}
      >
        <input className="grow" placeholder="New category, e.g. Starters" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
        <button className="primary" disabled={!name.trim() || add.isPending}>
          Add
        </button>
      </form>
      <ErrorBanner error={cats.error ?? add.error ?? update.error ?? remove.error} />
      <ul className="list">
        {list.map((c, i) => (
          <li key={c.id}>
            <CategoryName c={c} onSave={(n) => update.mutate({ ...c, name: n })} />
            <span className="muted small">
              {count(c.id)} dishes
              {c.channels.length > 0 && ` · ${channelsText(c.channels)}`}
              {c.availableFrom && c.availableTo && ` · ${c.availableFrom}–${c.availableTo}`}
            </span>
            <button className="small" onClick={() => setEdit(c)}>
              Channels & hours
            </button>
            <button className="small" disabled={i === 0} onClick={() => swap(i, i - 1)} aria-label="Move up">
              ↑
            </button>
            <button className="small" disabled={i === list.length - 1} onClick={() => swap(i, i + 1)} aria-label="Move down">
              ↓
            </button>
            <button className="icon-btn" onClick={() => confirm(`Delete ${c.name}? Its dishes stay, without a category.`) && remove.mutate(c.id)} aria-label="Delete">
              ×
            </button>
          </li>
        ))}
        {cats.data && list.length === 0 && <li className="muted">No categories yet.</li>}
      </ul>
      {edit && (
        <CategoryEditor
          c={edit}
          busy={update.isPending}
          error={update.error}
          onClose={() => setEdit(null)}
          onSave={(c) => update.mutate(c, { onSuccess: () => setEdit(null) })}
        />
      )}
    </section>
  );
}

function CategoryEditor({ c, busy, error, onClose, onSave }: { c: MenuCategory; busy: boolean; error: unknown; onClose: () => void; onSave: (c: MenuCategory) => void }) {
  const [channels, setChannels] = useState<SalesChannel[]>(c.channels);
  const [from, setFrom] = useState(c.availableFrom ?? "");
  const [to, setTo] = useState(c.availableTo ?? "");
  const ok = hoursOk(from, to);
  const save = () => ok && onSave({ ...c, channels, availableFrom: from || null, availableTo: to || null });
  return (
    <Modal
      title={`${c.name} — channels & hours`}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!ok || busy} onClick={save}>
            Save
          </button>
        </>
      }
    >
      <p className="muted small">Its dishes follow these unless a dish sets its own.</p>
      <ChannelChecks value={channels} onChange={setChannels} />
      <HoursFields
        from={from}
        to={to}
        onChange={(f, t) => {
          setFrom(f);
          setTo(t);
        }}
      />
      {!ok && <p className="error-text small">Give both times, or neither.</p>}
      <ErrorBanner error={error} />
    </Modal>
  );
}

function CategoryName({ c, onSave }: { c: MenuCategory; onSave: (name: string) => void }) {
  const [v, setV] = useState(c.name);
  return (
    <input
      className="grow"
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => v.trim() && v.trim() !== c.name && onSave(v.trim())}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      aria-label="Category name"
    />
  );
}

function Ingredients() {
  const { m } = useOutlet();
  const { ings, items } = useMenuData();
  const [edit, setEdit] = useState<Ingredient | "new" | null>(null);
  const usedIn = (id: string) => items.data?.filter((i) => i.recipe.some((r) => r.ingredientId === id)).length ?? 0;
  return (
    <section>
      <div className="filters">
        <span className="muted">Ingredients are shared by every outlet; stock is kept per outlet (Stock page). Prep items are made in batches from other ingredients.</span>
        <div className="spacer" />
        <button className="primary" onClick={() => setEdit("new")}>
          + New ingredient
        </button>
      </div>
      <ErrorBanner error={ings.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Ingredient</th>
            <th>Unit</th>
            <th className="num">Cost per unit</th>
            <th>Batch</th>
            <th className="num">Used in</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {ings.data?.map((g) => (
            <tr key={g.id} className="clickable" onClick={() => setEdit(g)}>
              <td className="strong">
                {g.name}
                {g.prep && <span className="badge small">prep</span>}
              </td>
              <td>{g.unit}</td>
              <td className="num">
                {m(g.cost)} <span className="muted small">/ {g.unit}</span>
              </td>
              <td className="muted">{g.prep ? `${qty(g.yield, g.unit)} from ${g.prepRecipe.length} ingredients` : "—"}</td>
              <td className="num">{usedIn(g.id)} dishes</td>
              <td className="actions">
                <button className="small">Edit</button>
              </td>
            </tr>
          ))}
          {ings.data?.length === 0 && (
            <tr>
              <td colSpan={6} className="empty">
                No ingredients yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {edit && <IngredientEditor ing={edit === "new" ? null : edit} all={ings.data ?? []} onClose={() => setEdit(null)} />}
    </section>
  );
}

function IngredientEditor({ ing, all, onClose }: { ing: Ingredient | null; all: Ingredient[]; onClose: () => void }) {
  const { bid, currency, m } = useOutlet();
  const qc = useQueryClient();
  const [name, setName] = useState(ing?.name ?? "");
  const [unit, setUnit] = useState<IngredientUnit>(ing?.unit ?? "kg");
  const [cost, setCost] = useState(ing ? toMoneyInput(ing.cost, currency) : "");
  const [prep, setPrep] = useState(ing?.prep ?? false);
  const [yieldText, setYieldText] = useState(ing?.prep ? String(ing.yield) : "");
  const [recipe, setRecipe] = useState<RecipeRow[]>(ing?.prepRecipe.map((r) => ({ ingredientId: r.ingredientId, quantity: String(r.quantity) })) ?? []);
  const inputs = all.filter((g) => g.id !== ing?.id);
  const byIng = useMemo(() => new Map(all.map((g) => [g.id, g])), [all]);
  const costMinor = cost.trim() ? parseMoney(cost, currency) : 0;
  const batch = posQty(yieldText);
  const rows = recipe.map((r) => ({ ingredientId: r.ingredientId, quantity: roundQty(Number(r.quantity)) }));
  const rowsOk = rows.length > 0 && rows.every((r) => r.ingredientId && Number.isFinite(r.quantity) && r.quantity > 0);
  const batchCost = rowsOk ? foodCost(rows, byIng) : 0;
  const valid = name.trim() && Number.isFinite(costMinor) && costMinor >= 0 && (!prep || (Number.isFinite(batch) && rowsOk));
  const done = () => {
    void qc.invalidateQueries({ queryKey: ["restaurant"] });
    onClose();
  };
  const save = useMutation({
    mutationFn: () => {
      const body: IngredientInput = { name: name.trim(), unit, cost: costMinor, prep, ...(prep ? { yield: batch, prepRecipe: rows } : { prepRecipe: [] }) };
      return ing ? api.restaurant.updateIngredient(bid, ing.id, body) : api.restaurant.createIngredient(bid, body);
    },
    onSuccess: done,
  });
  const remove = useMutation({ mutationFn: () => api.restaurant.deleteIngredient(bid, ing!.id), onSuccess: done });
  return (
    <Modal
      title={ing ? `Edit ${ing.name}` : "New ingredient"}
      onClose={onClose}
      wide={prep}
      footer={
        <>
          {ing && (
            <button className="danger" disabled={remove.isPending} onClick={() => confirm(`Remove ${ing.name}?`) && remove.mutate()}>
              Remove
            </button>
          )}
          <div className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!valid || save.isPending} onClick={() => save.mutate()}>
            Save
          </button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) save.mutate();
        }}
      >
        <label className="field">
          <span>Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} autoFocus maxLength={120} />
        </label>
        <div className="grid2">
          <label className="field">
            <span>Unit</span>
            <select value={unit} onChange={(e) => setUnit(e.target.value as IngredientUnit)}>
              {UNITS.map((u) => (
                <option key={u} value={u}>
                  {u}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Cost per {unit}</span>
            <input value={cost} onChange={(e) => setCost(e.target.value)} inputMode="decimal" placeholder="0.00" />
          </label>
        </div>
        {unit === "g" || unit === "ml" ? (
          <p className="muted small">Costs are kept in whole minor units (cents, paise…) per unit; for cheap items bought by weight, kg / l is more precise.</p>
        ) : null}
        <label className="check">
          <input type="checkbox" checked={prep} onChange={(e) => setPrep(e.target.checked)} />
          Prep item (made in batches in the kitchen: gravy, dough, sauce…)
        </label>
        {prep && (
          <>
            <label className="field">
              <span>One batch makes ({unit})</span>
              <input className={yieldText && !Number.isFinite(batch) ? "invalid" : ""} inputMode="decimal" value={yieldText} onChange={(e) => setYieldText(e.target.value)} />
            </label>
            <h3>Batch recipe</h3>
            <p className="muted small">What one batch uses. Making it (Stock → Production) takes these from stock; its cost becomes what the batch cost.</p>
            <RecipeTable rows={recipe} setRows={setRecipe} ingredients={inputs} perLabel="Quantity per batch" />
            {rowsOk && (
              <p className="muted">
                Batch cost <strong>{m(batchCost)}</strong>
                {Number.isFinite(batch) && ` · ${m(Math.round(batchCost / batch))} per ${unit}`}
              </p>
            )}
          </>
        )}
        <button type="submit" hidden />
        <ErrorBanner error={save.error ?? remove.error} />
      </form>
    </Modal>
  );
}
