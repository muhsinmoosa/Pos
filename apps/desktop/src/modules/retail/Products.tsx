import { parseMoney, toMoneyInput, type Category, type Product, type ProductInput, type TaxRate, type Unit } from "@pos/api-client";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner, LimitNotice, UsageBadge } from "../../components/Notices";
import { Pager } from "../../components/Pager";
import { api, errorMessage } from "../../lib/api";
import { money, pct } from "../../lib/format";
import { useSession } from "../../lib/session";
import { LabelsModal } from "./Labels";
import { variantLabel } from "./till";

const UNITS: Unit[] = ["each", "kg", "g", "l", "ml"];
const LIMIT = 50;
/** Plan limit on active products. */
const ACTIVE_PRODUCTS = "retail.active_products";
const LEGACY = "legacy";

const ratePct = (r: TaxRate) => pct(r.components.reduce((s, c) => s + c.rateBps, 0));

/** Variants right under their parent when both are on the page; the rest in server order. */
function grouped(items: Product[]): { p: Product; child: boolean }[] {
  const onPage = new Set(items.map((p) => p.id));
  const kids = new Map<string, Product[]>();
  for (const p of items) if (p.parentId && onPage.has(p.parentId)) kids.set(p.parentId, [...(kids.get(p.parentId) ?? []), p]);
  const out: { p: Product; child: boolean }[] = [];
  for (const p of items) {
    if (p.parentId && onPage.has(p.parentId)) continue;
    out.push({ p, child: !!p.parentId });
    for (const k of kids.get(p.id) ?? []) out.push({ p: k, child: true });
  }
  return out;
}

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
  const [addVariants, setAddVariants] = useState<Product | null>(null);
  const [showCats, setShowCats] = useState(false);
  const [picked, setPicked] = useState<Map<string, Product>>(new Map());
  const [labels, setLabels] = useState(false);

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
      api.retail.products(bid, {
        q: search || undefined,
        active: active === "all" ? undefined : active === "true",
        categoryId: categoryId || undefined,
        limit: LIMIT,
        offset,
      }),
    enabled: !!bid,
    placeholderData: keepPreviousData,
  });
  const categories = useQuery({ queryKey: ["categories", bid], queryFn: () => api.retail.categories(bid), enabled: !!bid });
  const rates = useQuery({ queryKey: ["tax-rates", bid], queryFn: () => api.taxRates(bid), enabled: !!bid });
  const catName = (id: string | null) => categories.data?.find((c) => c.id === id)?.name ?? "";
  const rows = useMemo(() => grouped(products.data?.items ?? []), [products.data]);
  const taxOf = (p: Product) => {
    const r = p.taxRateId ? rates.data?.find((x) => x.id === p.taxRateId) : undefined;
    return r ? r.name : pct(p.taxRateBps);
  };

  const toggleActive = useMutation({
    mutationFn: (p: Product) => api.retail.updateProduct(bid, p.id, { ...toInput(p), active: !p.active }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["products", bid] });
      void reloadMe();
    },
  });
  const toggle = (p: Product) =>
    setPicked((m) => {
      const n = new Map(m);
      if (n.has(p.id)) n.delete(p.id);
      else n.set(p.id, p);
      return n;
    });
  const pageSellable = rows.map((r) => r.p).filter((p) => !p.hasVariants);
  const allPicked = pageSellable.length > 0 && pageSellable.every((p) => picked.has(p.id));
  const saved = () => {
    void qc.invalidateQueries({ queryKey: ["products", bid] });
    void reloadMe();
  };

  if (!business) return <div className="empty">No business.</div>;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Products</h1>
        <UsageBadge business={business} limit={ACTIVE_PRODUCTS} />
        <div className="spacer" />
        <button disabled={!picked.size} onClick={() => setLabels(true)}>
          Print labels{picked.size ? ` (${picked.size})` : ""}
        </button>
        <button onClick={() => setShowCats(true)}>Categories</button>
        <button className="primary" onClick={() => setEditing("new")}>
          + New product
        </button>
      </div>
      <LimitNotice business={business} limit={ACTIVE_PRODUCTS} />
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
        {picked.size > 0 && (
          <button className="small" onClick={() => setPicked(new Map())}>
            Clear selection
          </button>
        )}
      </div>
      <ErrorBanner error={products.error ?? toggleActive.error} />
      <table className="table">
        <thead>
          <tr>
            <th>
              <input
                type="checkbox"
                aria-label="Select all on this page for labels"
                checked={allPicked}
                onChange={() =>
                  setPicked((m) => {
                    const n = new Map(m);
                    for (const p of pageSellable) if (allPicked) n.delete(p.id);
                    else n.set(p.id, p);
                    return n;
                  })
                }
              />
            </th>
            <th>Name</th>
            <th>SKU</th>
            <th>Barcode</th>
            <th>Category</th>
            <th>Unit</th>
            <th className="num">Price</th>
            <th className="num">MRP</th>
            <th className="num">Cost</th>
            <th>Tax</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ p, child }) => (
            <tr key={p.id} className="clickable" onClick={() => setEditing(p)}>
              <td onClick={(e) => e.stopPropagation()}>
                {!p.hasVariants && <input type="checkbox" aria-label={`Label for ${p.name}`} checked={picked.has(p.id)} onChange={() => toggle(p)} />}
              </td>
              <td className="strong" style={child ? { paddingLeft: 28 } : undefined}>
                {child && <span className="muted">↳ </span>}
                {child && variantLabel(p.attributes) ? variantLabel(p.attributes) : p.name}
                {child && variantLabel(p.attributes) && <div className="muted small">{p.name}</div>}
                {p.hasVariants && (
                  <span className="badge" title={p.variantOptions.join(", ")}>
                    variants: {p.variantOptions.join(", ")}
                  </span>
                )}
              </td>
              <td>{p.sku}</td>
              <td className="mono">
                {p.barcode}
                {p.barcodes?.length > 0 && <span className="muted small"> +{p.barcodes.length}</span>}
              </td>
              <td>{catName(p.categoryId)}</td>
              <td>{p.unit}</td>
              <td className="num">
                {money(p.price, currency)}
                {p.aboveMrp && (
                  <span className="badge warn" title="Price is above the MRP">
                    &gt; MRP
                  </span>
                )}
              </td>
              <td className="num muted">{p.mrp != null ? money(p.mrp, currency) : ""}</td>
              <td className="num muted">{money(p.cost, currency)}</td>
              <td>
                {taxOf(p)}
                {p.taxCode && <div className="muted small mono">{p.taxCode}</div>}
              </td>
              <td onClick={(e) => e.stopPropagation()}>
                <button className={`badge clickable ${p.active ? "ok" : ""}`} onClick={() => toggleActive.mutate(p)} title="Toggle active">
                  {p.active ? "Active" : "Inactive"}
                </button>
              </td>
            </tr>
          ))}
          {products.data?.items.length === 0 && (
            <tr>
              <td colSpan={11} className="empty">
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
          rates={rates.data ?? []}
          onClose={() => setEditing(null)}
          onAddVariants={(p) => {
            setEditing(null);
            setAddVariants(p);
          }}
          onSaved={(p, created) => {
            setEditing(null);
            saved();
            // A new parent: straight on to its variants.
            if (created && p.variantOptions?.length) setAddVariants(p);
          }}
        />
      )}
      {addVariants && (
        <AddVariantsModal
          bid={bid}
          currency={currency}
          parent={addVariants}
          onClose={() => setAddVariants(null)}
          onDone={() => {
            setAddVariants(null);
            saved();
          }}
        />
      )}
      {labels && <LabelsModal products={[...picked.values()]} currency={currency} onClose={() => setLabels(false)} />}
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
  taxRateId: p.taxRateId,
  taxCode: p.taxCode,
  mrp: p.mrp,
  plu: p.plu,
  trackBatches: p.trackBatches,
  parentId: p.parentId,
  variantOptions: p.variantOptions ?? [],
  attributes: p.attributes ?? {},
  barcodes: (p.barcodes ?? []).map((b) => ({ barcode: b.barcode, label: b.label, packSize: b.packSize, price: b.price })),
  active: p.active,
});

interface PackRow {
  barcode: string;
  label: string;
  packSize: string;
  price: string;
}

function ProductForm({
  bid,
  currency,
  product,
  categories,
  rates,
  onClose,
  onSaved,
  onAddVariants,
}: {
  bid: string;
  currency: string;
  product: Product | null;
  categories: Category[];
  rates: TaxRate[];
  onClose: () => void;
  onSaved: (p: Product, created: boolean) => void;
  onAddVariants: (p: Product) => void;
}) {
  const [f, setF] = useState({
    name: product?.name ?? "",
    sku: product?.sku ?? "",
    barcode: product?.barcode ?? "",
    categoryId: product?.categoryId ?? "",
    unit: product?.unit ?? ("each" as Unit),
    price: product ? toMoneyInput(product.price, currency) : "",
    cost: product ? toMoneyInput(product.cost, currency) : "",
    // New products start on a core rate; products without one keep their legacy %.
    rate: product ? product.taxRateId ?? LEGACY : rates.find((r) => !r.archived)?.id ?? LEGACY,
    tax: product ? String(product.taxRateBps / 100) : "0",
    taxCode: product?.taxCode ?? "",
    mrp: product?.mrp != null ? toMoneyInput(product.mrp, currency) : "",
    plu: product?.plu ?? "",
    trackBatches: product?.trackBatches ?? false,
    hasVariants: (product?.variantOptions?.length ?? 0) > 0,
    options: (product?.variantOptions ?? []).join(", "),
    active: product?.active ?? true,
  });
  const [attrs, setAttrs] = useState<Record<string, string>>(product?.attributes ?? {});
  const [packs, setPacks] = useState<PackRow[]>(
    (product?.barcodes ?? []).map((b) => ({
      barcode: b.barcode,
      label: b.label,
      packSize: String(b.packSize),
      price: b.price != null ? toMoneyInput(b.price, currency) : "",
    })),
  );
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));
  // Rates may arrive after the form opens: a new product then starts on the first one.
  const firstRate = rates.find((r) => !r.archived)?.id;
  useEffect(() => {
    if (!product && firstRate) setF((x) => (x.rate === LEGACY ? { ...x, rate: firstRate } : x));
  }, [product, firstRate]);
  const [localError, setLocalError] = useState<string | null>(null);
  const parent = useQuery({
    queryKey: ["product", bid, product?.parentId],
    queryFn: () => api.retail.product(bid, product!.parentId!),
    enabled: !!product?.parentId,
  });
  const attrKeys = [...new Set([...(parent.data?.variantOptions ?? []), ...Object.keys(attrs)])];
  // The rate a product uses may be archived since: keep it listed.
  const rateChoices = rates.filter((r) => !r.archived || r.id === product?.taxRateId);

  const priceNum = f.price.trim() ? parseMoney(f.price, currency) : NaN;
  const mrpNum = f.mrp.trim() ? parseMoney(f.mrp, currency) : null;
  const overMrp = mrpNum != null && Number.isFinite(priceNum) && priceNum > mrpNum;

  const save = useMutation({
    mutationFn: (input: ProductInput) => (product ? api.retail.updateProduct(bid, product.id, input) : api.retail.createProduct(bid, input)),
    onSuccess: (p) => onSaved(p, !product),
  });
  const del = useMutation({ mutationFn: () => api.retail.deleteProduct(bid, product!.id), onSuccess: () => onSaved(product!, false) });

  const submit = () => {
    const price = priceNum;
    const cost = f.cost.trim() ? parseMoney(f.cost, currency) : 0;
    const legacy = f.rate === LEGACY;
    const taxRateBps = legacy ? Math.round(Number(f.tax) * 100) : product?.taxRateBps ?? 0;
    if (!f.name.trim()) return setLocalError("Name is required");
    if (!Number.isFinite(price) || price < 0) return setLocalError("Enter a valid price");
    if (!Number.isFinite(cost) || cost < 0) return setLocalError("Enter a valid cost");
    if (mrpNum != null && (!Number.isFinite(mrpNum) || mrpNum < 0)) return setLocalError("Enter a valid MRP");
    if (legacy && (!Number.isFinite(taxRateBps) || taxRateBps < 0 || taxRateBps > 10000)) return setLocalError("Tax rate must be 0–100%");
    const barcodes: NonNullable<ProductInput["barcodes"]> = [];
    for (const r of packs) {
      if (!r.barcode.trim()) continue;
      const size = Number(r.packSize || "1");
      const pp = r.price.trim() ? parseMoney(r.price, currency) : null;
      if (!Number.isFinite(size) || size <= 0) return setLocalError(`Pack size of ${r.barcode} must be more than 0`);
      if (pp != null && (!Number.isFinite(pp) || pp < 0)) return setLocalError(`Enter a valid pack price for ${r.barcode}`);
      barcodes.push({ barcode: r.barcode.trim(), label: r.label.trim(), packSize: size, price: pp });
    }
    const options = f.hasVariants ? [...new Set(f.options.split(",").map((s) => s.trim()).filter(Boolean))] : [];
    if (f.hasVariants && !options.length) return setLocalError("Name the options the variants differ in (e.g. Size, Colour)");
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
      taxRateId: legacy ? null : f.rate,
      taxCode: f.taxCode.trim(),
      mrp: mrpNum,
      plu: f.plu.trim(),
      trackBatches: f.trackBatches,
      parentId: product?.parentId ?? null,
      variantOptions: options,
      attributes: product?.parentId ? Object.fromEntries(Object.entries(attrs).filter(([, v]) => v.trim())) : {},
      barcodes,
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
          {product && (product.variantOptions?.length ?? 0) > 0 && <button onClick={() => onAddVariants(product)}>Add variant(s)…</button>}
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
        {product?.parentId && (
          <div className="span2">
            <span className="muted small">Variant of {parent.data?.name ?? "…"}</span>
            <div className="form-grid">
              {attrKeys.map((k) => (
                <label key={k} className="field">
                  <span>{k}</span>
                  <input value={attrs[k] ?? ""} onChange={(e) => setAttrs((a) => ({ ...a, [k]: e.target.value }))} />
                </label>
              ))}
            </div>
          </div>
        )}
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
          <span>
            Price ({currency}
            {f.unit !== "each" ? ` per ${f.unit}` : ""})
          </span>
          <input inputMode="decimal" value={f.price} onChange={(e) => set("price", e.target.value)} required />
        </label>
        <label className="field">
          <span>MRP ({currency}, printed on the pack)</span>
          <input inputMode="decimal" value={f.mrp} onChange={(e) => set("mrp", e.target.value)} placeholder="—" />
          {overMrp && <span className="warn-text small">The price is above the MRP.</span>}
        </label>
        <label className="field">
          <span>Cost ({currency})</span>
          <input inputMode="decimal" value={f.cost} onChange={(e) => set("cost", e.target.value)} />
        </label>
        <label className="field">
          <span>Tax rate</span>
          <select value={f.rate} onChange={(e) => set("rate", e.target.value)}>
            {rateChoices.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} ({ratePct(r)}){r.archived ? " — archived" : ""}
              </option>
            ))}
            <option value={LEGACY}>Legacy %</option>
          </select>
        </label>
        {f.rate === LEGACY && (
          <label className="field">
            <span>Legacy tax %</span>
            <input inputMode="decimal" value={f.tax} onChange={(e) => set("tax", e.target.value)} />
          </label>
        )}
        <label className="field">
          <span>Tax code (goods/services code, e.g. HSN/SAC)</span>
          <input value={f.taxCode} onChange={(e) => set("taxCode", e.target.value)} />
        </label>
        <label className="field">
          <span>PLU (item code on weighing-scale labels)</span>
          <input inputMode="numeric" value={f.plu} onChange={(e) => set("plu", e.target.value.replace(/\D/g, ""))} />
        </label>
        <label className="check">
          <input type="checkbox" checked={f.trackBatches} onChange={(e) => set("trackBatches", e.target.checked)} />
          Track batches and expiry dates
        </label>
        <label className="check">
          <input type="checkbox" checked={f.active} onChange={(e) => set("active", e.target.checked)} />
          Active (sold in stores; counts toward the plan limit)
        </label>
        {!product?.parentId && (
          <div className="span2">
            <label className="check">
              <input type="checkbox" checked={f.hasVariants} onChange={(e) => set("hasVariants", e.target.checked)} />
              Has variants (sizes, colours…): the product itself isn't sold, its variants are
            </label>
            {f.hasVariants && (
              <label className="field">
                <span>Options, comma-separated</span>
                <input value={f.options} onChange={(e) => set("options", e.target.value)} placeholder="Size, Colour" />
              </label>
            )}
          </div>
        )}
        <div className="span2">
          <div className="section-head">
            <strong>Extra barcodes and packs</strong>
            <button type="button" className="small" onClick={() => setPacks((p) => [...p, { barcode: "", label: "", packSize: "1", price: "" }])}>
              + Barcode
            </button>
          </div>
          {packs.length > 0 && (
            <table className="table compact">
              <thead>
                <tr>
                  <th>Barcode</th>
                  <th>Label</th>
                  <th className="num">Pack size</th>
                  <th className="num">Pack price</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {packs.map((r, i) => {
                  const upd = (patch: Partial<PackRow>) => setPacks((p) => p.map((x, j) => (j === i ? { ...x, ...patch } : x)));
                  return (
                    <tr key={i}>
                      <td>
                        <input value={r.barcode} onChange={(e) => upd({ barcode: e.target.value })} placeholder="Scan" />
                      </td>
                      <td>
                        <input value={r.label} onChange={(e) => upd({ label: e.target.value })} placeholder="Case of 12" />
                      </td>
                      <td className="num">
                        <input className="qty-input" inputMode="decimal" value={r.packSize} onChange={(e) => upd({ packSize: e.target.value })} />
                      </td>
                      <td className="num">
                        <input
                          className="disc-input"
                          inputMode="decimal"
                          value={r.price}
                          onChange={(e) => upd({ price: e.target.value })}
                          placeholder="size × price"
                        />
                      </td>
                      <td>
                        <button type="button" className="icon-btn" aria-label="Remove barcode" onClick={() => setPacks((p) => p.filter((_, j) => j !== i))}>
                          ×
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          <p className="muted small">Pack size 1 is just another barcode for the item; a bigger size sells that many units at once.</p>
        </div>
        <button type="submit" hidden />
      </form>
      {localError && <div className="banner error">{localError}</div>}
      <ErrorBanner error={save.error ?? del.error} />
    </Modal>
  );
}

/** Every combination of the values typed per option ("S, M, L" × "Red, Blue"). */
function combinations(options: string[], values: Record<string, string>): Record<string, string>[] {
  let out: Record<string, string>[] = [{}];
  for (const o of options) {
    const vs = (values[o] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!vs.length) continue;
    out = out.flatMap((a) => vs.map((v) => ({ ...a, [o]: v })));
  }
  return out.filter((a) => Object.keys(a).length > 0);
}

interface VariantRow {
  attributes: Record<string, string>;
  barcode: string;
  sku: string;
  price: string;
  status?: "ok" | string;
}

/** Creates child products of a parent: its price, tax, unit and category as defaults. */
function AddVariantsModal({
  bid,
  currency,
  parent,
  onClose,
  onDone,
}: {
  bid: string;
  currency: string;
  parent: Product;
  onClose: () => void;
  onDone: () => void;
}) {
  const options = parent.variantOptions ?? [];
  const [values, setValues] = useState<Record<string, string>>({});
  const [rows, setRows] = useState<VariantRow[]>([]);
  const [busy, setBusy] = useState(false);
  const blank = (attributes: Record<string, string>): VariantRow => ({
    attributes,
    barcode: "",
    sku: "",
    price: toMoneyInput(parent.price, currency),
  });
  const upd = (i: number, patch: Partial<VariantRow>) => setRows((r) => r.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  const create = async () => {
    setBusy(true);
    const next = [...rows];
    for (let i = 0; i < next.length; i++) {
      const r = next[i];
      if (r.status === "ok") continue;
      const attrs = Object.fromEntries(Object.entries(r.attributes).filter(([, v]) => v.trim()));
      if (!Object.keys(attrs).length) {
        next[i] = { ...r, status: "Fill in at least one option" };
        continue;
      }
      const price = parseMoney(r.price, currency);
      if (!Number.isFinite(price) || price < 0) {
        next[i] = { ...r, status: "Enter a valid price" };
        continue;
      }
      try {
        await api.retail.createProduct(bid, {
          ...toInput(parent),
          name: `${parent.name} ${variantLabel(attrs)}`,
          sku: r.sku.trim(),
          barcode: r.barcode.trim(),
          price,
          plu: "",
          parentId: parent.id,
          variantOptions: [],
          attributes: attrs,
          barcodes: [],
        });
        next[i] = { ...r, status: "ok" };
      } catch (e) {
        next[i] = { ...r, status: errorMessage(e) };
      }
      setRows([...next]);
    }
    setRows(next);
    setBusy(false);
    if (next.every((r) => r.status === "ok")) onDone();
  };

  return (
    <Modal
      title={`Variants of ${parent.name}`}
      onClose={() => !busy && (rows.some((r) => r.status === "ok") ? onDone() : onClose())}
      wide
      footer={
        <>
          <button disabled={busy} onClick={() => setRows((r) => [...r, blank({})])}>
            + One row
          </button>
          <div className="spacer" />
          <button disabled={busy} onClick={rows.some((r) => r.status === "ok") ? onDone : onClose}>
            Close
          </button>
          <button className="primary" disabled={busy || !rows.some((r) => r.status !== "ok")} onClick={() => void create()}>
            {busy ? "Creating…" : `Create ${rows.filter((r) => r.status !== "ok").length} variant(s)`}
          </button>
        </>
      }
    >
      <p className="muted small">
        Each variant is its own product with its own barcode and stock; it starts with the parent's price, tax, unit and category.
      </p>
      <div className="form-grid">
        {options.map((o) => (
          <label key={o} className="field">
            <span>{o} values, comma-separated</span>
            <input value={values[o] ?? ""} onChange={(e) => setValues((v) => ({ ...v, [o]: e.target.value }))} />
          </label>
        ))}
      </div>
      <button
        className="small"
        disabled={!combinations(options, values).length}
        onClick={() => setRows((r) => [...r.filter((x) => x.status === "ok"), ...combinations(options, values).map(blank)])}
      >
        Make rows for every combination
      </button>
      <table className="table compact">
        <thead>
          <tr>
            {options.map((o) => (
              <th key={o}>{o}</th>
            ))}
            <th>Barcode</th>
            <th>SKU</th>
            <th className="num">Price</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {options.map((o) => (
                <td key={o}>
                  <input
                    value={r.attributes[o] ?? ""}
                    disabled={r.status === "ok"}
                    onChange={(e) => upd(i, { attributes: { ...r.attributes, [o]: e.target.value } })}
                  />
                </td>
              ))}
              <td>
                <input value={r.barcode} disabled={r.status === "ok"} onChange={(e) => upd(i, { barcode: e.target.value })} />
              </td>
              <td>
                <input value={r.sku} disabled={r.status === "ok"} onChange={(e) => upd(i, { sku: e.target.value })} />
              </td>
              <td className="num">
                <input className="disc-input" inputMode="decimal" value={r.price} disabled={r.status === "ok"} onChange={(e) => upd(i, { price: e.target.value })} />
              </td>
              <td>
                {r.status === "ok" ? (
                  <span className="badge ok">Created</span>
                ) : r.status ? (
                  <span className="error-text small">{r.status}</span>
                ) : (
                  <button className="icon-btn" aria-label="Remove row" onClick={() => setRows((x) => x.filter((_, j) => j !== i))}>
                    ×
                  </button>
                )}
              </td>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td colSpan={options.length + 4} className="empty">
                Type the values above and make the rows, or add one row at a time.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </Modal>
  );
}

function CategoriesManager({ bid, categories, onClose }: { bid: string; categories: Category[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [edit, setEdit] = useState<{ id: string; name: string } | null>(null);
  const done = () => qc.invalidateQueries({ queryKey: ["categories", bid] });
  const create = useMutation({ mutationFn: () => api.retail.createCategory(bid, name.trim()), onSuccess: () => (setName(""), done()) });
  const update = useMutation({
    mutationFn: (c: { id: string; name: string }) => api.retail.updateCategory(bid, c.id, c.name.trim()),
    onSuccess: () => (setEdit(null), done()),
  });
  const remove = useMutation({ mutationFn: (id: string) => api.retail.deleteCategory(bid, id), onSuccess: done });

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
