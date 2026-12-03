import { decodeScaleLabel, type RetailSettings } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ChainControls } from "../../components/ChainControls";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { money, qty } from "../../lib/format";
import { useSession } from "../../lib/session";
import { bpsToInput, parsePercent, ProductSearch } from "./backoffice";

/** Settings → Retail (owners/admins change it; everyone reads it, tills use the scale label format). */
export function RetailSettingsTab() {
  const { business } = useSession();
  const bid = business?.id ?? "";
  const q = useQuery({ queryKey: ["retailSettings", bid], queryFn: () => api.retail.settings(bid), enabled: !!bid });
  if (!business) return null;
  return (
    <>
      <ErrorBanner error={q.error} />
      {q.data && <SettingsForm bid={bid} initial={q.data} readOnly={!business.role} />}
      <RetailChainPanel bid={bid} />
    </>
  );
}

/** Head office: whether stores set their own prices and run their own promotions; price zones. */
function RetailChainPanel({ bid }: { bid: string }) {
  return (
    <ChainControls
      scope="retail"
      location="store"
      rules={[
        { key: "storePrices", label: "Stores set their own prices", help: "store managers change the store price of a product" },
        { key: "storePromotions", label: "Stores run their own promotions", help: "for their store only; head office's apply everywhere" },
      ]}
      loadPolicy={() => api.retail.chainPolicy(bid)}
      savePolicy={(p) => api.retail.saveChainPolicy(bid, p)}
      zones={async () =>
        (await api.retail.priceZones(bid)).map((z) => ({ ...z, prices: z.prices.map((p) => ({ id: p.productId, name: p.name, price: p.price })) }))
      }
      saveZone={(id, z) => {
        const body = { ...z, prices: z.prices.map((p) => ({ productId: p.id, price: p.price })) };
        return id ? api.retail.updatePriceZone(bid, id, body) : api.retail.createPriceZone(bid, body);
      }}
      deleteZone={(id) => api.retail.deletePriceZone(bid, id)}
      itemPicker={(pick) => <ProductSearch bid={bid} placeholder="Add a product" onPick={(p) => pick(p.id, p.name, p.price)} />}
    />
  );
}

function SettingsForm({ bid, initial, readOnly }: { bid: string; initial: RetailSettings; readOnly: boolean }) {
  const { currency } = useSession();
  const qc = useQueryClient();
  const [f, setF] = useState({
    discount: initial.discountApprovalBps >= 10000 ? "" : bpsToInput(initial.discountApprovalBps),
    prefixes: initial.scale.prefixes.join(", "),
    itemDigits: initial.scale.itemDigits,
    embeds: initial.scale.embeds,
    decimals: String(initial.scale.decimals),
    nearExpiryDays: String(initial.nearExpiryDays),
    expiredPolicy: initial.expiredPolicy,
  });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((o) => ({ ...o, [k]: v }));
  const [test, setTest] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const prefixes = f.prefixes
    .split(/[\s,]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const decimals = Number(f.decimals);
  const scale = { prefixes, itemDigits: f.itemDigits, embeds: f.embeds, decimals: Number.isInteger(decimals) ? decimals : 3 };
  const decoded = test.trim() ? decodeScaleLabel(test, scale) : null;

  const m = useMutation({
    mutationFn: (s: RetailSettings) => api.retail.saveSettings(bid, s),
    onSuccess: (s) => {
      qc.setQueryData(["retailSettings", bid], s);
      setSaved(true);
    },
  });
  const submit = () => {
    setSaved(false);
    const disc = f.discount.trim() ? parsePercent(f.discount) : 10000;
    if (!Number.isFinite(disc)) return setErr("The discount threshold is a percent from 0 to 100 (empty = never ask).");
    if (prefixes.some((p) => !/^\d{2}$/.test(p))) return setErr("Scale label prefixes are two digits each, e.g. 21, 22.");
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 3) return setErr("Weight decimals are 0 to 3.");
    const days = Number(f.nearExpiryDays);
    if (!Number.isInteger(days) || days < 0 || days > 365) return setErr("Near-expiry days are a whole number from 0 to 365.");
    setErr(null);
    m.mutate({
      discountApprovalBps: disc,
      scale: { prefixes, itemDigits: f.itemDigits, embeds: f.embeds, decimals },
      nearExpiryDays: days,
      expiredPolicy: f.expiredPolicy,
    });
  };

  return (
    <form
      className="panel narrow"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {readOnly && <div className="banner">Only business owners and admins can change these settings.</div>}
      <fieldset disabled={readOnly}>
        <h3>Discounts</h3>
        <label className="field">
          <span>Manual discounts above this percent of the bill need a manager's PIN (empty = never)</span>
          <input inputMode="decimal" value={f.discount} onChange={(e) => set("discount", e.target.value)} placeholder="e.g. 10" />
        </label>

        <h3>Weighing-scale labels</h3>
        <p className="muted small">
          EAN-13 labels printed by the scale: 2-digit prefix, the product's PLU, then the weight or the price, and a check digit.
        </p>
        <div className="form-grid">
          <label className="field">
            <span>Prefixes</span>
            <input value={f.prefixes} onChange={(e) => set("prefixes", e.target.value)} placeholder="21, 22, 23" />
          </label>
          <label className="field">
            <span>PLU digits</span>
            <select value={f.itemDigits} onChange={(e) => set("itemDigits", Number(e.target.value))}>
              {[4, 5, 6].map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>The label carries</span>
            <select value={f.embeds} onChange={(e) => set("embeds", e.target.value as "weight" | "price")}>
              <option value="weight">Weight</option>
              <option value="price">Price</option>
            </select>
          </label>
          <label className="field">
            <span>Weight decimals</span>
            <input inputMode="numeric" value={f.decimals} disabled={f.embeds === "price"} onChange={(e) => set("decimals", e.target.value)} />
          </label>
        </div>
        <label className="field">
          <span>Decode a test label</span>
          <input className="mono" inputMode="numeric" value={test} onChange={(e) => setTest(e.target.value)} placeholder="Scan or type a 13-digit label" />
        </label>
        {test.trim() && (
          <p className={decoded ? "ok-text" : "error-text"}>
            {decoded
              ? `PLU ${decoded.plu} · ${decoded.quantity != null ? `weight ${qty(decoded.quantity)}` : `price ${money(decoded.price ?? 0, currency)}`}`
              : "Not a scale label with these settings (13 digits, one of the prefixes, a valid check digit)."}
          </p>
        )}

        <h3>Expiry</h3>
        <div className="form-grid">
          <label className="field">
            <span>Near expiry: days before the expiry date</span>
            <input inputMode="numeric" value={f.nearExpiryDays} onChange={(e) => set("nearExpiryDays", e.target.value)} />
          </label>
          <label className="field">
            <span>Selling expired stock</span>
            <select value={f.expiredPolicy} onChange={(e) => set("expiredPolicy", e.target.value as "block" | "warn")}>
              <option value="block">Block the sale</option>
              <option value="warn">Warn the cashier</option>
            </select>
          </label>
        </div>
        <div className="row">
          <button className="primary" disabled={m.isPending}>
            Save
          </button>
          {saved && <span className="ok-text">Saved</span>}
        </div>
      </fieldset>
      {err && <div className="banner error">{err}</div>}
      <ErrorBanner error={m.error} />
    </form>
  );
}
