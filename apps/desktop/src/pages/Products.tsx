import { parseMoney, toMoneyInput, type Category, type Product, type ProductInput, type Unit } from "@pos/api-client";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Modal } from "../components/Modal";
import { ErrorBanner, UpgradeNotice, UsageBadge } from "../components/Notices";
import { Pager } from "../components/Pager";
import { api } from "../lib/api";
import { money, pct } from "../lib/format";
import { useSession } from "../lib/session";

const UNITS: Unit[] = ["each", "kg", "g", "l", "ml"];
const LIMIT = 50;

export function ProductsPage() {
  const { business, currency, reloadMe } = useSession();
  const bid = business?.id ?? "";
  const qc = useQueryClient();
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [active, setActive] = useState<"all" | "true" | "false">("all");
  const [categoryId, setCategoryId] = useState("");
  const [offset, setOffset] = useState(0);
  const [editing, setEditing] = useState<Product | "new" | null>(null);
  const [showCats, setShowCats] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => {
      setSearch(q);
      setOffset(0);
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  const products = useQuery({
    queryKey: ["products", bid, search, active, categoryId, offset],
    queryFn: () =>
      api.products(bid, {
        q: search || undefined,
        active: active === "all" ? undefined : active === "true",
        categoryId: categoryId || undefined,
        limit: LIMIT,
        offset,
      }),
    enabled: !!bid,
    placeholderData: keepPreviousData,
  });
  const categories = useQuery({ queryKey: ["categories", bid], queryFn: () => api.categories(bid), enabled: !!bid });
  const catName = (id: string | null) => categories.data?.find((c) => c.id === id)?.name ?? "";

  const toggleActive = useMutation({
    mutationFn: (p: Product) => api.updateProduct(bid, p.id, { ...toInput(p), active: !p.active }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["products", bid] });
      void reloadMe();
    },
  });

  if (!business) return <div className="empty">No business.</div>;
  const atLimit =
    business.limits.maxActiveProducts != null && business.usage.activeProducts >= business.limits.maxActiveProducts;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Products</h1>
        <UsageBadge business={business} kind="products" />
        <div className="spacer" />
        <button onClick={() => setShowCats(true)}>Categories</button>
        <button className="primary" onClick={() => setEditing("new")}>
          + New product
        </button>
      </div>
      {atLimit && <UpgradeNotice limit="active_products" max={business.limits.maxActiveProducts ?? undefined} />}
      <div className="filters">
        <input className="search" placeholder="Search name, SKU or barcode" value={q} onChange={(e) => setQ(e.target.value)} />
        <select value={active} onChange={(e) => (setActive(e.target.value as typeof active), setOffset(0))}>
          <option value="all">All</option>
          <option value="true">Active</option>
          <option value="false">Inactive</option>
        </select>
        <select value={categoryId} onChange={(e) => (setCategoryId(e.target.value), setOffset(0))}>
          <option value="">All categories</option>
          {categories.data?.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </div>
      <ErrorBanner error={products.error ?? toggleActive.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>SKU</th>
            <th>Barcode</th>
            <th>Category</th>
            <th>Unit</th>
            <th className="num">Price</th>
            <th className="num">Cost</th>
            <th className="num">Tax</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {products.data?.items.map((p) => (
            <tr key={p.id} className="clickable" onClick={() => setEditing(p)}>
              <td className="strong">{p.name}</td>
              <td>{p.sku}</td>
              <td className="mono">{p.barcode}</td>
              <td>{catName(p.categoryId)}</td>
              <td>{p.unit}</td>
              <td className="num">{money(p.price, currency)}</td>
              <td className="num muted">{money(p.cost, currency)}</td>
              <td className="num">{pct(p.taxRateBps)}</td>
              <td onClick={(e) => e.stopPropagation()}>
                <button
                  className={`badge clickable ${p.active ? "ok" : ""}`}
                  onClick={() => toggleActive.mutate(p)}
                  title="Toggle active"
                >
                  {p.active ? "Active" : "Inactive"}
                </button>
              </td>
            </tr>
          ))}
          {products.data?.items.length === 0 && (
            <tr>
              <td colSpan={9} className="empty">
                No products found.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {products.data && <Pager offset={offset} limit={LIMIT} total={products.data.total} onChange={setOffset} />}

      {editing && (
        <ProductForm
          bid={bid}
          currency={currency}
          product={editing === "new" ? null : editing}
          categories={categories.data ?? []}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void qc.invalidateQueries({ queryKey: ["products", bid] });
            void reloadMe();
          }}
        />
      )}
      {showCats && <CategoriesManager bid={bid} categories={categories.data ?? []} onClose={() => setShowCats(false)} />}
    </div>
  );
}

const toInput = (p: Product): ProductInput => ({
  name: p.name,
  sku: p.sku,
  barcode: p.barcode,
  categoryId: p.categoryId,
  unit: p.unit,
  price: p.price,
  cost: p.cost,
  taxRateBps: p.taxRateBps,
  active: p.active,
});

function ProductForm({
  bid,
  currency,
  product,
  categories,
  onClose,
  onSaved,
}: {
  bid: string;
  currency: string;
  product: Product | null;
  categories: Category[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [f, setF] = useState({
    name: product?.name ?? "",
    sku: product?.sku ?? "",
    barcode: product?.barcode ?? "",
    categoryId: product?.categoryId ?? "",
    unit: product?.unit ?? ("each" as Unit),
    price: product ? toMoneyInput(product.price, currency) : "",
    cost: product ? toMoneyInput(product.cost, currency) : "",
    tax: product ? String(product.taxRateBps / 100) : "0",
    active: product?.active ?? true,
  });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));
  const [localError, setLocalError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: (input: ProductInput) => (product ? api.updateProduct(bid, product.id, input) : api.createProduct(bid, input)),
    onSuccess: onSaved,
  });
  const del = useMutation({ mutationFn: () => api.deleteProduct(bid, product!.id), onSuccess: onSaved });

  const submit = () => {
    const price = parseMoney(f.price, currency);
    const cost = f.cost.trim() ? parseMoney(f.cost, currency) : 0;
    const taxRateBps = Math.round(Number(f.tax) * 100);
    if (!f.name.trim()) return setLocalError("Name is required");
    if (!Number.isFinite(price) || price < 0) return setLocalError("Enter a valid price");
    if (!Number.isFinite(cost) || cost < 0) return setLocalError("Enter a valid cost");
    if (!Number.isFinite(taxRateBps) || taxRateBps < 0 || taxRateBps > 10000) return setLocalError("Tax rate must be 0–100%");
    setLocalError(null);
    save.mutate({
      name: f.name.trim(),
      sku: f.sku.trim(),
      barcode: f.barcode.trim(),
      categoryId: f.categoryId || null,
      unit: f.unit,
      price,
      cost,
      taxRateBps,
      active: f.active,
    });
  };

  return (
    <Modal
      title={product ? `Edit ${product.name}` : "New product"}
      onClose={onClose}
      wide
      footer={
        <>
          {product && (
            <button
              className="danger"
              disabled={del.isPending}
              onClick={() => confirm(`Delete ${product.name}? Past sales keep their lines.`) && del.mutate()}
            >
              Delete
            </button>
          )}
          <div className="spacer" />
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={submit} disabled={save.isPending}>
            {save.isPending ? "Saving…" : "Save"}
          </button>
        </>
      }
    >
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label className="field span2">
          <span>Name</span>
          <input value={f.name} onChange={(e) => set("name", e.target.value)} required autoFocus />
        </label>
        <label className="field">
          <span>SKU</span>
          <input value={f.sku} onChange={(e) => set("sku", e.target.value)} />
        </label>
        <label className="field">
          <span>Barcode</span>
          <input value={f.barcode} onChange={(e) => set("barcode", e.target.value)} placeholder="Scan into this field" />
        </label>
        <label className="field">
          <span>Category</span>
          <select value={f.categoryId} onChange={(e) => set("categoryId", e.target.value)}>
            <option value="">—</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Unit</span>
          <select value={f.unit} onChange={(e) => set("unit", e.target.value as Unit)}>
            {UNITS.map((u) => (
              <option key={u}>{u}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Price ({currency}{f.unit !== "each" ? ` per ${f.unit}` : ""})</span>
          <input inputMode="decimal" value={f.price} onChange={(e) => set("price", e.target.value)} required />
        </label>
        <label className="field">
          <span>Cost ({currency})</span>
          <input inputMode="decimal" value={f.cost} onChange={(e) => set("cost", e.target.value)} />
        </label>
        <label className="field">
          <span>Tax rate %</span>
          <input inputMode="decimal" value={f.tax} onChange={(e) => set("tax", e.target.value)} list="tax-rates" />
          <datalist id="tax-rates">
            {["0", "5", "12", "18", "28"].map((t) => (
              <option key={t} value={t} />
            ))}
          </datalist>
        </label>
        <label className="check">
          <input type="checkbox" checked={f.active} onChange={(e) => set("active", e.target.checked)} />
          Active (sold in stores; counts toward the plan limit)
        </label>
        <button type="submit" hidden />
      </form>
      {localError && <div className="banner error">{localError}</div>}
      <ErrorBanner error={save.error ?? del.error} />
    </Modal>
  );
}

function CategoriesManager({ bid, categories, onClose }: { bid: string; categories: Category[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [edit, setEdit] = useState<{ id: string; name: string } | null>(null);
  const done = () => qc.invalidateQueries({ queryKey: ["categories", bid] });
  const create = useMutation({ mutationFn: () => api.createCategory(bid, name.trim()), onSuccess: () => (setName(""), done()) });
  const update = useMutation({
    mutationFn: (c: { id: string; name: string }) => api.updateCategory(bid, c.id, c.name.trim()),
    onSuccess: () => (setEdit(null), done()),
  });
  const remove = useMutation({ mutationFn: (id: string) => api.deleteCategory(bid, id), onSuccess: done });

  return (
    <Modal title="Categories" onClose={onClose}>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) create.mutate();
        }}
      >
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New category" autoFocus />
        <button className="primary" disabled={!name.trim() || create.isPending}>
          Add
        </button>
      </form>
      <ErrorBanner error={create.error ?? update.error ?? remove.error} />
      <ul className="list">
        {categories.map((c) => (
          <li key={c.id}>
            {edit?.id === c.id ? (
              <form
                className="row grow"
                onSubmit={(e) => {
                  e.preventDefault();
                  update.mutate(edit);
                }}
              >
                <input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} autoFocus />
                <button className="primary small">Save</button>
                <button type="button" className="small" onClick={() => setEdit(null)}>
                  Cancel
                </button>
              </form>
            ) : (
              <>
                <span className="grow">{c.name}</span>
                <button className="small" onClick={() => setEdit({ id: c.id, name: c.name })}>
                  Rename
                </button>
                <button className="small danger" onClick={() => confirm(`Delete ${c.name}?`) && remove.mutate(c.id)}>
                  Delete
                </button>
              </>
            )}
          </li>
        ))}
        {categories.length === 0 && <li className="muted">No categories yet.</li>}
      </ul>
    </Modal>
  );
}
