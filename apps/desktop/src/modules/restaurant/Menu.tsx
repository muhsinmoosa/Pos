import {
  parseMoney,
  toMoneyInput,
  type FoodType,
  type Ingredient,
  type IngredientUnit,
  type MenuCategory,
  type MenuItem,
  type MenuItemInput,
} from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner, LimitNotice, UsageBadge } from "../../components/Notices";
import { api } from "../../lib/api";
import { pct, roundQty } from "../../lib/format";
import { FOOD_TYPES, FoodDot, pctToBps, useOutlet } from "./common";

const LIMIT_KEY = "restaurant.menu_items";
const UNITS: IngredientUnit[] = ["g", "kg", "ml", "l", "each"];
const STATIONS = ["kitchen", "bar"];
type Tab = "dishes" | "categories" | "ingredients";

/** Food cost of one portion: Σ quantity × the ingredient's cost per unit (minor units). */
export function foodCost(recipe: { ingredientId: string; quantity: number }[], byId: Map<string, Ingredient>): number {
  return Math.round(recipe.reduce((s, r) => s + r.quantity * (byId.get(r.ingredientId)?.cost ?? 0), 0));
}

/** Food cost as a share of the price before GST (prices may include it). */
export function foodCostPct(cost: number, price: number, taxRateBps: number, pricesIncludeTax: boolean): number | null {
  const net = pricesIncludeTax ? (price * 10000) / (10000 + taxRateBps) : price;
  return net > 0 ? Math.round((cost / net) * 10000) : null;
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
  const { m, pricesIncludeTax } = useOutlet();
  const { items, cats, ings } = useMenuData();
  const [q, setQ] = useState("");
  const [cat, setCat] = useState("");
  const [edit, setEdit] = useState<MenuItem | "new" | null>(null);
  const byIng = useMemo(() => new Map((ings.data ?? []).map((g) => [g.id, g])), [ings.data]);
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
            <th className="num">GST</th>
            <th className="num">Food cost</th>
            <th className="num">Cost %</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.map((it) => {
            const cost = foodCost(it.recipe, byIng);
            const share = it.recipe.length ? foodCostPct(cost, it.price, it.taxRateBps, pricesIncludeTax) : null;
            return (
              <tr key={it.id} className={`clickable${it.active ? "" : " muted"}`} onClick={() => setEdit(it)}>
                <td className="strong">
                  <FoodDot type={it.foodType} /> {it.name}
                  {!it.active && <span className="badge small">inactive</span>}
                </td>
                <td className="mono">{it.shortCode}</td>
                <td>{it.categoryId ? catName.get(it.categoryId) : "—"}</td>
                <td>{it.station}</td>
                <td className="num">{m(it.price)}</td>
                <td className="num">{pct(it.taxRateBps)}</td>
                <td className="num">{it.recipe.length ? m(cost) : <span className="muted">no recipe</span>}</td>
                <td className={`num ${share != null && share > 3500 ? "warn-text" : ""}`}>{share != null ? pct(share) : "—"}</td>
                <td className="actions">
                  <button className="small">Edit</button>
                </td>
              </tr>
            );
          })}
          {items.data && list.length === 0 && (
            <tr>
              <td colSpan={9} className="empty">
                {items.data.length ? "No dishes match." : "No dishes yet. Add the first one."}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {edit && (
        <DishEditor
          item={edit === "new" ? null : edit}
          categories={cats.data ?? []}
          ingredients={ings.data ?? []}
          onClose={() => setEdit(null)}
        />
      )}
    </section>
  );
}

function DishEditor({
  item,
  categories,
  ingredients,
  onClose,
}: {
  item: MenuItem | null;
  categories: MenuCategory[];
  ingredients: Ingredient[];
  onClose: () => void;
}) {
  const { bid, m, currency, pricesIncludeTax, reloadMe } = useOutlet();
  const qc = useQueryClient();
  const [name, setName] = useState(item?.name ?? "");
  const [code, setCode] = useState(item?.shortCode ?? "");
  const [desc, setDesc] = useState(item?.description ?? "");
  const [categoryId, setCategoryId] = useState(item?.categoryId ?? "");
  const [price, setPrice] = useState(item ? toMoneyInput(item.price, currency) : "");
  const [gst, setGst] = useState(item ? String(item.taxRateBps / 100) : "5");
  const [food, setFood] = useState<FoodType>(item?.foodType ?? "veg");
  const initialStation = item?.station ?? "kitchen";
  const [stationSel, setStationSel] = useState(STATIONS.includes(initialStation) ? initialStation : "custom");
  const [customStation, setCustomStation] = useState(STATIONS.includes(initialStation) ? "" : initialStation);
  const [active, setActive] = useState(item?.active ?? true);
  const [recipe, setRecipe] = useState<{ ingredientId: string; quantity: string }[]>(
    item?.recipe.map((r) => ({ ingredientId: r.ingredientId, quantity: String(r.quantity) })) ?? [],
  );
  const byIng = useMemo(() => new Map(ingredients.map((g) => [g.id, g])), [ingredients]);
  const priceMinor = parseMoney(price, currency);
  const taxBps = pctToBps(gst);
  const station = stationSel === "custom" ? customStation.trim().toLowerCase() : stationSel;
  const rows = recipe.map((r) => ({ ingredientId: r.ingredientId, quantity: roundQty(Number(r.quantity)) }));
  const rowsOk = rows.every((r) => r.ingredientId && Number.isFinite(r.quantity) && r.quantity > 0);
  const cost = rowsOk ? foodCost(rows, byIng) : 0;
  const share = rowsOk && rows.length && Number.isFinite(priceMinor) ? foodCostPct(cost, priceMinor, Number.isFinite(taxBps) ? taxBps : 0, pricesIncludeTax) : null;
  const valid = name.trim() && Number.isFinite(priceMinor) && priceMinor >= 0 && Number.isFinite(taxBps) && station && rowsOk;

  const done = () => {
    void qc.invalidateQueries({ queryKey: ["restaurant"] });
    void reloadMe(); // plan usage (active dishes)
    onClose();
  };
  const save = useMutation({
    mutationFn: () => {
      const body: MenuItemInput = {
        name: name.trim(),
        shortCode: code.trim().toUpperCase(),
        description: desc.trim(),
        categoryId: categoryId || null,
        price: priceMinor,
        taxRateBps: taxBps,
        foodType: food,
        station,
        active,
        recipe: rows,
      };
      return item ? api.restaurant.updateItem(bid, item.id, body) : api.restaurant.createItem(bid, body);
    },
    onSuccess: done,
  });
  const remove = useMutation({ mutationFn: () => api.restaurant.deleteItem(bid, item!.id), onSuccess: done });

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
          <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} maxLength={12} className="mono" name="shortCode" />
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
        <label className="field">
          <span>Price{pricesIncludeTax ? " (incl. GST)" : " (before GST)"}</span>
          <input value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal" className={Number.isFinite(priceMinor) || !price ? "" : "invalid"} name="price" />
        </label>
        <label className="field">
          <span>GST %</span>
          <input value={gst} onChange={(e) => setGst(e.target.value)} inputMode="decimal" className={Number.isFinite(taxBps) ? "" : "invalid"} name="gst" />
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
        <label className="check">
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
          On the menu (active)
        </label>
        <label className="field span2">
          <span>Description (optional; shown online)</span>
          <input value={desc} onChange={(e) => setDesc(e.target.value)} maxLength={500} />
        </label>

        <div className="span2">
          <h3>Recipe (per portion)</h3>
          <p className="muted small">Sending a KOT uses these ingredients from the outlet's stock; a dish runs out when one of them does. No recipe = stock not tracked.</p>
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
              {recipe.map((r, i) => {
                const g = byIng.get(r.ingredientId);
                const q = Number(r.quantity);
                return (
                  <tr key={i}>
                    <td>
                      <select
                        value={r.ingredientId}
                        onChange={(e) => setRecipe((cur) => cur.map((x, j) => (j === i ? { ...x, ingredientId: e.target.value } : x)))}
                        aria-label="Ingredient"
                      >
                        <option value="">— choose —</option>
                        {ingredients.map((g) => (
                          <option key={g.id} value={g.id} disabled={g.id !== r.ingredientId && recipe.some((x) => x.ingredientId === g.id)}>
                            {g.name}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="num">
                      <input
                        className={`qty-input${r.quantity && !(q > 0) ? " invalid" : ""}`}
                        inputMode="decimal"
                        value={r.quantity}
                        onChange={(e) => setRecipe((cur) => cur.map((x, j) => (j === i ? { ...x, quantity: e.target.value } : x)))}
                        aria-label="Quantity per portion"
                      />
                    </td>
                    <td className="muted">{g?.unit ?? ""}</td>
                    <td className="num">{g && q > 0 ? m(Math.round(q * g.cost)) : "—"}</td>
                    <td>
                      <button type="button" className="icon-btn" onClick={() => setRecipe((cur) => cur.filter((_, j) => j !== i))} aria-label="Remove ingredient">
                        ×
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="row" style={{ marginTop: 8 }}>
            <button type="button" className="small" onClick={() => setRecipe((cur) => [...cur, { ingredientId: "", quantity: "" }])} disabled={!ingredients.length}>
              + Ingredient
            </button>
            {!ingredients.length && <span className="muted small">Add ingredients first (Ingredients tab).</span>}
            <div className="spacer" />
            {recipe.length > 0 && (
              <span>
                Food cost per portion <strong>{m(cost)}</strong>
                {share != null && <span className={`badge ${share > 3500 ? "warn" : "ok"}`}>{pct(share)} of price</span>}
              </span>
            )}
          </div>
        </div>
        <button type="submit" hidden />
        <div className="span2">
          <ErrorBanner error={save.error ?? remove.error} />
        </div>
      </form>
    </Modal>
  );
}

function Categories() {
  const { bid } = useOutlet();
  const qc = useQueryClient();
  const { cats, items } = useMenuData();
  const [name, setName] = useState("");
  const refresh = () => void qc.invalidateQueries({ queryKey: ["restaurant", "categories", bid] });
  const add = useMutation({
    mutationFn: () => api.restaurant.createCategory(bid, { name: name.trim(), position: cats.data?.length ?? 0 }),
    onSuccess: () => {
      setName("");
      refresh();
    },
  });
  const update = useMutation({
    mutationFn: (c: MenuCategory) => api.restaurant.updateCategory(bid, c.id, { name: c.name, position: c.position }),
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
            <span className="muted small">{count(c.id)} dishes</span>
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
    </section>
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
        <span className="muted">Ingredients are shared by every outlet; stock is kept per outlet (Stock page).</span>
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
            <th className="num">Used in</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {ings.data?.map((g) => (
            <tr key={g.id} className="clickable" onClick={() => setEdit(g)}>
              <td className="strong">{g.name}</td>
              <td>{g.unit}</td>
              <td className="num">
                {m(g.cost)} <span className="muted small">/ {g.unit}</span>
              </td>
              <td className="num">{usedIn(g.id)} dishes</td>
              <td className="actions">
                <button className="small">Edit</button>
              </td>
            </tr>
          ))}
          {ings.data?.length === 0 && (
            <tr>
              <td colSpan={5} className="empty">
                No ingredients yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {edit && <IngredientEditor ing={edit === "new" ? null : edit} onClose={() => setEdit(null)} />}
    </section>
  );
}

function IngredientEditor({ ing, onClose }: { ing: Ingredient | null; onClose: () => void }) {
  const { bid, currency } = useOutlet();
  const qc = useQueryClient();
  const [name, setName] = useState(ing?.name ?? "");
  const [unit, setUnit] = useState<IngredientUnit>(ing?.unit ?? "kg");
  const [cost, setCost] = useState(ing ? toMoneyInput(ing.cost, currency) : "");
  const costMinor = cost.trim() ? parseMoney(cost, currency) : 0;
  const valid = name.trim() && Number.isFinite(costMinor) && costMinor >= 0;
  const done = () => {
    void qc.invalidateQueries({ queryKey: ["restaurant"] });
    onClose();
  };
  const save = useMutation({
    mutationFn: () => {
      const body = { name: name.trim(), unit, cost: costMinor };
      return ing ? api.restaurant.updateIngredient(bid, ing.id, body) : api.restaurant.createIngredient(bid, body);
    },
    onSuccess: done,
  });
  const remove = useMutation({ mutationFn: () => api.restaurant.deleteIngredient(bid, ing!.id), onSuccess: done });
  return (
    <Modal
      title={ing ? `Edit ${ing.name}` : "New ingredient"}
      onClose={onClose}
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
          <p className="muted small">Costs are kept in whole {currency === "INR" ? "paise" : "cents"} per unit; for cheap items bought by weight, kg / l is more precise.</p>
        ) : null}
        <button type="submit" hidden />
        <ErrorBanner error={save.error ?? remove.error} />
      </form>
    </Modal>
  );
}
