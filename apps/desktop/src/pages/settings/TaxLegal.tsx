import type { Business, Store, TaxComponent, TaxRate } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { pct } from "../../lib/format";
import { useSession } from "../../lib/session";

/** Countries offered in the picker: those with tax presets first, then common others. */
const OTHER_COUNTRIES = ["BD", "BH", "DE", "FR", "ID", "IE", "KE", "KW", "LK", "NG", "NL", "NP", "OM", "PH", "PK", "QA", "ZA"];
const countryName = (code: string) => {
  try {
    return new Intl.DisplayNames(undefined, { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
};
const gstinRe = /^[0-9]{2}[A-Z0-9]{10}[0-9A-Z]Z[0-9A-Z]$/;

/** Legal and tax details, tax rates and each location's registration: what invoices need, for any country. */
export function TaxLegalTab({ business }: { business: Business }) {
  return (
    <div className="grid2 top">
      <BusinessDetails business={business} />
      <div>
        <TaxRates business={business} />
        <StoreTax business={business} />
      </div>
    </div>
  );
}

function BusinessDetails({ business }: { business: Business }) {
  const { reloadMe } = useSession();
  const presets = useQuery({ queryKey: ["taxPresets"], queryFn: () => api.taxPresets(), staleTime: Infinity });
  const [f, setF] = useState(business);
  const [saved, setSaved] = useState(false);
  useEffect(() => setF(business), [business]);
  const set = <K extends keyof Business>(k: K, v: Business[K]) => (setSaved(false), setF((x) => ({ ...x, [k]: v })));
  const save = useMutation({ mutationFn: () => api.updateBusiness(business.id, f), onSuccess: () => (setSaved(true), void reloadMe()) });
  const preset = presets.data?.find((p) => p.country === f.country);
  const countries = [...(presets.data?.map((p) => p.country) ?? []), ...OTHER_COUNTRIES];
  const gstinBad = f.country === "IN" && f.taxId !== "" && !gstinRe.test(f.taxId.toUpperCase());
  const readOnly = !business.role;
  return (
    <form className="panel" onSubmit={(e) => (e.preventDefault(), save.mutate())}>
      <h2>Legal and tax details</h2>
      <fieldset disabled={readOnly}>
        <label className="field">
          <span>Country</span>
          <select
            value={f.country}
            onChange={(e) => {
              const p = presets.data?.find((x) => x.country === e.target.value);
              setF((x) => ({ ...x, country: e.target.value, taxIdLabel: p?.taxIdLabel ?? "Tax ID" }));
            }}
          >
            <option value="">Not set</option>
            {countries.map((c) => (
              <option key={c} value={c}>
                {countryName(c)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Legal name (if different from {business.name})</span>
          <input value={f.legalName} onChange={(e) => set("legalName", e.target.value)} />
        </label>
        <div className="form-grid">
          <label className="field">
            <span>{f.taxIdLabel || "Tax ID"}</span>
            <input className="mono" value={f.taxId} onChange={(e) => set("taxId", e.target.value.toUpperCase())} placeholder={f.country === "IN" ? "32ABCDE1234F1Z5" : ""} />
            {gstinBad && <span className="error-text small">A GSTIN is 15 characters: state code, PAN, entity, Z, check.</span>}
          </label>
          <label className="field">
            <span>What it is called</span>
            <input value={f.taxIdLabel} onChange={(e) => set("taxIdLabel", e.target.value)} />
          </label>
          <label className="field">
            <span>Region / state code</span>
            <input value={f.region} onChange={(e) => set("region", e.target.value)} placeholder={f.country === "IN" ? "From the GSTIN, e.g. 32" : ""} />
          </label>
          <label className="field">
            <span>Food licence (FSSAI…)</span>
            <input value={f.foodLicence} onChange={(e) => set("foodLicence", e.target.value)} />
          </label>
        </div>
        <label className="field">
          <span>Registered address</span>
          <textarea rows={2} value={f.address} onChange={(e) => set("address", e.target.value)} />
        </label>
        <label className="field">
          <span>Round bills to</span>
          <select value={f.roundTo} onChange={(e) => set("roundTo", Number(e.target.value))}>
            <option value={0}>No rounding</option>
            <option value={5}>0.05</option>
            <option value={10}>0.10</option>
            <option value={50}>0.50</option>
            <option value={100}>1 (whole unit)</option>
            <option value={500}>5</option>
            <option value={1000}>10</option>
          </select>
        </label>
        <label className="check">
          <input type="checkbox" checked={f.pricesIncludeTax} onChange={(e) => set("pricesIncludeTax", e.target.checked)} /> Prices include tax
          {preset && preset.pricesIncludeTax !== f.pricesIncludeTax && (
            <span className="muted small"> (usual in {countryName(f.country)}: {preset.pricesIncludeTax ? "included" : "added at the till"})</span>
          )}
        </label>
        <div className="row">
          <button className="primary" disabled={save.isPending || gstinBad}>
            Save
          </button>
          {saved && <span className="ok-text">Saved</span>}
        </div>
      </fieldset>
      <ErrorBanner error={save.error} />
    </form>
  );
}

const rateBps = (comps: TaxComponent[] | null) => (comps ?? []).reduce((a, c) => a + c.rateBps, 0);

function TaxRates({ business }: { business: Business }) {
  const qc = useQueryClient();
  const key = ["taxRates", business.id];
  const rates = useQuery({ queryKey: key, queryFn: () => api.taxRates(business.id) });
  const [editing, setEditing] = useState<TaxRate | "new" | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const preset = useMutation({ mutationFn: () => api.applyTaxPreset(business.id, business.country), onSuccess: () => qc.invalidateQueries({ queryKey: key }) });
  const archive = useMutation({
    mutationFn: (r: TaxRate) => api.updateTaxRate(business.id, r.id, { name: r.name, components: r.components, interComponents: r.interComponents, archived: !r.archived }),
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
  });
  const list = rates.data?.filter((r) => showArchived || !r.archived) ?? [];
  return (
    <section className="panel">
      <div className="row between">
        <h2>Tax rates</h2>
        <div className="actions">
          {business.country && (
            <button onClick={() => preset.mutate()} disabled={preset.isPending} title="Adds the country's standard rates you don't have yet">
              Add {countryName(business.country)} rates
            </button>
          )}
          <button className="primary" onClick={() => setEditing("new")}>
            + Rate
          </button>
        </div>
      </div>
      <p className="muted small">Products and dishes point at a rate. Inter-region components apply when the buyer is in another region (IGST in India).</p>
      <ErrorBanner error={rates.error ?? preset.error ?? archive.error} />
      <table className="table compact">
        <tbody>
          {list.map((r) => (
            <tr key={r.id} className={r.archived ? "muted" : ""}>
              <td className="strong">{r.name}</td>
              <td className="small">
                {r.components.map((c) => `${c.name} ${pct(c.rateBps)}`).join(" + ")}
                {r.interComponents && <span className="muted"> · other region: {r.interComponents.map((c) => `${c.name} ${pct(c.rateBps)}`).join(" + ")}</span>}
              </td>
              <td className="num">{pct(rateBps(r.components))}</td>
              <td className="actions">
                <button className="small" onClick={() => setEditing(r)}>
                  Edit
                </button>
                <button className="small" onClick={() => archive.mutate(r)}>
                  {r.archived ? "Restore" : "Archive"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <label className="check small">
        <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived
      </label>
      {editing && <RateForm business={business} rate={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={() => (setEditing(null), void qc.invalidateQueries({ queryKey: key }))} />}
    </section>
  );
}

function CompRows({ comps, onChange }: { comps: TaxComponent[]; onChange: (c: TaxComponent[]) => void }) {
  return (
    <>
      {comps.map((c, i) => (
        <div key={i} className="row">
          <input aria-label="Component name" value={c.name} placeholder="CGST" onChange={(e) => onChange(comps.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
          <input
            aria-label="Percent"
            inputMode="decimal"
            style={{ width: 90 }}
            value={c.rateBps / 100}
            onChange={(e) => onChange(comps.map((x, j) => (j === i ? { ...x, rateBps: Math.round(Number(e.target.value) * 100) || 0 } : x)))}
          />
          <span>%</span>
          <button type="button" className="small" onClick={() => onChange(comps.filter((_, j) => j !== i))} aria-label="Remove component">
            ×
          </button>
        </div>
      ))}
      <button type="button" className="small" onClick={() => onChange([...comps, { name: "", rateBps: 0 }])}>
        + Component
      </button>
    </>
  );
}

function RateForm({ business, rate, onClose, onSaved }: { business: Business; rate: TaxRate | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(rate?.name ?? "");
  const [comps, setComps] = useState<TaxComponent[]>(rate?.components ?? [{ name: "", rateBps: 0 }]);
  const [inter, setInter] = useState<TaxComponent[] | null>(rate?.interComponents ?? null);
  const save = useMutation({
    mutationFn: () => {
      const body = { name: name.trim(), components: comps, interComponents: inter?.length ? inter : null };
      return rate ? api.updateTaxRate(business.id, rate.id, { ...body, archived: rate.archived }) : api.createTaxRate(business.id, body);
    },
    onSuccess: onSaved,
  });
  return (
    <Modal
      title={rate ? `Edit ${rate.name}` : "New tax rate"}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" disabled={!name.trim() || comps.length === 0 || save.isPending} onClick={() => save.mutate()}>
            Save
          </button>
        </>
      }
    >
      <label className="field">
        <span>Name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="GST 18%" autoFocus />
      </label>
      <h3>Components</h3>
      <CompRows comps={comps} onChange={setComps} />
      <h3>For buyers in another region</h3>
      {inter ? (
        <CompRows comps={inter} onChange={setInter} />
      ) : (
        <button type="button" onClick={() => setInter([{ name: "IGST", rateBps: rateBps(comps) }])}>
          Add inter-region components
        </button>
      )}
      <ErrorBanner error={save.error} />
    </Modal>
  );
}

function StoreTax({ business }: { business: Business }) {
  const { reloadMe } = useSession();
  const stores = useQuery({ queryKey: ["stores", business.id], queryFn: () => api.stores(business.id) });
  return (
    <section className="panel">
      <h2>Each location</h2>
      <p className="muted small">A location registered separately (one GSTIN per state in India) has its own tax ID and region; blank uses the business's.</p>
      <ErrorBanner error={stores.error} />
      {stores.data?.map((s) => <StoreTaxRow key={s.id} store={s} onSaved={() => (void stores.refetch(), void reloadMe())} />)}
    </section>
  );
}

function StoreTaxRow({ store, onSaved }: { store: Store; onSaved: () => void }) {
  const [f, setF] = useState({ region: store.region, taxId: store.taxId, foodLicence: store.foodLicence, requireShift: store.requireShift });
  const save = useMutation({
    mutationFn: () => api.updateStore(store.id, { name: store.name, code: store.code, address: store.address, phone: store.phone, timezone: store.timezone, ...f }),
    onSuccess: onSaved,
  });
  const dirty = f.region !== store.region || f.taxId !== store.taxId || f.foodLicence !== store.foodLicence || f.requireShift !== store.requireShift;
  return (
    <form className="store-tax" onSubmit={(e) => (e.preventDefault(), save.mutate())}>
      <div className="strong">{store.name}</div>
      <div className="row">
        <input aria-label="Tax ID" placeholder="Tax ID" value={f.taxId} onChange={(e) => setF({ ...f, taxId: e.target.value.toUpperCase() })} />
        <input aria-label="Region" placeholder="Region" value={f.region} onChange={(e) => setF({ ...f, region: e.target.value })} style={{ width: 90 }} />
        <input aria-label="Food licence" placeholder="Food licence" value={f.foodLicence} onChange={(e) => setF({ ...f, foodLicence: e.target.value })} />
      </div>
      <div className="row">
        <label className="check">
          <input type="checkbox" checked={f.requireShift} onChange={(e) => setF({ ...f, requireShift: e.target.checked })} /> Require an open shift to take payments
        </label>
        <div className="spacer" />
        <button disabled={!dirty || save.isPending}>Save</button>
      </div>
      <ErrorBanner error={save.error} />
    </form>
  );
}
