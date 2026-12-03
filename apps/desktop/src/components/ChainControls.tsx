import { parseMoney, toMoneyInput } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { Modal } from "./Modal";
import { ErrorBanner } from "./Notices";

/** A price zone as both modules have it: a name, its locations and a price per item. */
export interface Zone {
  id: string;
  name: string;
  storeIds: string[];
  prices: { id: string; name: string; price: number }[];
}
export type ZoneInput = Omit<Zone, "id" | "prices"> & { prices: { id: string; price: number }[] };

export interface ChainControlsProps<P extends object> {
  /** React Query key prefix, e.g. "restaurant". */
  scope: string;
  /** "outlet" | "store". */
  location: string;
  rules: { key: keyof P & string; label: string; help: string }[];
  loadPolicy: () => Promise<P>;
  savePolicy: (p: P) => Promise<P>;
  zones: () => Promise<Zone[]>;
  saveZone: (id: string | null, z: ZoneInput) => Promise<unknown>;
  deleteZone: (id: string) => Promise<unknown>;
  /** A search box or select that calls onPick with an item and its normal price. */
  itemPicker: (onPick: (id: string, name: string, price: number) => void) => ReactNode;
}

/**
 * Settings for head office of a chain: what locations may change themselves, and price zones. Everyone can read;
 * only business owners/admins (core can_manage_chain) can change.
 */
export function ChainControls<P extends object>(props: ChainControlsProps<P>) {
  const { business } = useSession();
  const qc = useQueryClient();
  const readOnly = !business?.role;
  const policy = useQuery({ queryKey: [props.scope, "chain", business?.id], queryFn: props.loadPolicy, enabled: !!business });
  const zones = useQuery({ queryKey: [props.scope, "zones", business?.id], queryFn: props.zones, enabled: !!business });
  const stores = useQuery({ queryKey: ["stores", business?.id], queryFn: () => api.stores(business!.id), enabled: !!business });
  const save = useMutation({
    mutationFn: props.savePolicy,
    onSuccess: (p) => qc.setQueryData([props.scope, "chain", business?.id], p),
  });
  const [editing, setEditing] = useState<Zone | "new" | null>(null);
  const storeName = (id: string) => stores.data?.find((s) => s.id === id)?.name ?? "…";
  const p = policy.data as Record<string, boolean> | undefined;

  return (
    <div className="panel narrow">
      <h3>Chain controls</h3>
      <p className="muted small">
        What each {props.location} may change by itself. Business owners and admins (head office) can always change everything.
      </p>
      {readOnly && <div className="banner">Only business owners and admins can change these settings.</div>}
      <ErrorBanner error={policy.error ?? save.error} />
      {p &&
        props.rules.map((r) => (
          <label key={r.key} className="check" title={r.help}>
            <input
              type="checkbox"
              checked={!!p[r.key]}
              disabled={readOnly || save.isPending}
              onChange={(e) => save.mutate({ ...(policy.data as P), [r.key]: e.target.checked })}
            />
            {r.label} <span className="muted small">— {r.help}</span>
          </label>
        ))}

      <div className="section-head" style={{ marginTop: 16 }}>
        <h3>Price zones</h3>
        <div className="spacer" />
        <button className="primary" disabled={readOnly} onClick={() => setEditing("new")}>
          + New zone
        </button>
      </div>
      <p className="muted small">
        A named price list for a group of {props.location}s (a city, an airport). Items not priced in the zone sell at their normal
        price; {/^[aeiou]/i.test(props.location) ? "an" : "a"} {props.location}'s own price still comes first.
      </p>
      <ErrorBanner error={zones.error} />
      <table className="table">
        <thead>
          <tr>
            <th>Zone</th>
            <th>{props.location === "outlet" ? "Outlets" : "Stores"}</th>
            <th>Prices</th>
          </tr>
        </thead>
        <tbody>
          {zones.data?.map((z) => (
            <tr key={z.id} className={readOnly ? "" : "clickable"} onClick={() => !readOnly && setEditing(z)}>
              <td className="strong">{z.name}</td>
              <td>{z.storeIds.map(storeName).join(", ") || "—"}</td>
              <td className="muted">{z.prices.length} items</td>
            </tr>
          ))}
          {zones.data?.length === 0 && (
            <tr>
              <td colSpan={3} className="empty">
                No price zones: every {props.location} sells at the normal price.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {editing && (
        <ZoneForm
          props={props}
          zone={editing === "new" ? null : editing}
          stores={stores.data ?? []}
          onClose={() => {
            setEditing(null);
            void qc.invalidateQueries({ queryKey: [props.scope, "zones"] });
          }}
        />
      )}
    </div>
  );
}

function ZoneForm<P extends object>({
  props,
  zone,
  stores,
  onClose,
}: {
  props: ChainControlsProps<P>;
  zone: Zone | null;
  stores: { id: string; name: string }[];
  onClose: () => void;
}) {
  const { currency } = useSession();
  const [name, setName] = useState(zone?.name ?? "");
  const [storeIds, setStoreIds] = useState<string[]>(zone?.storeIds ?? []);
  const [prices, setPrices] = useState(() => (zone?.prices ?? []).map((p) => ({ ...p, input: toMoneyInput(p.price, currency) })));
  const [err, setErr] = useState<string | null>(null);
  const save = useMutation({ mutationFn: (z: ZoneInput) => props.saveZone(zone?.id ?? null, z), onSuccess: onClose });
  const del = useMutation({ mutationFn: () => props.deleteZone(zone!.id), onSuccess: onClose });

  const submit = () => {
    if (!name.trim()) return setErr("Name the zone.");
    const out: { id: string; price: number }[] = [];
    for (const p of prices) {
      const v = parseMoney(p.input, currency);
      if (!p.input.trim() || !Number.isFinite(v) || v < 0) return setErr(`Enter a price for ${p.name}.`);
      out.push({ id: p.id, price: v });
    }
    setErr(null);
    save.mutate({ name: name.trim(), storeIds, prices: out });
  };

  return (
    <Modal
      title={zone ? `Zone ${zone.name}` : "New price zone"}
      onClose={onClose}
      wide
      footer={
        <>
          {zone && (
            <button className="danger" disabled={del.isPending} onClick={() => confirm(`Delete the zone ${zone.name}?`) && del.mutate()}>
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
        <input value={name} onChange={(e) => setName(e.target.value)} autoFocus placeholder="e.g. Airport" />
      </label>
      <h3>{props.location === "outlet" ? "Outlets" : "Stores"} in this zone</h3>
      <p className="muted small">A {props.location} is in one zone at most: ticking it here moves it from any other zone.</p>
      <div className="row" style={{ flexWrap: "wrap" }}>
        {stores.map((s) => (
          <label key={s.id} className="check">
            <input
              type="checkbox"
              checked={storeIds.includes(s.id)}
              onChange={(e) => setStoreIds(e.target.checked ? [...storeIds, s.id] : storeIds.filter((x) => x !== s.id))}
            />
            {s.name}
          </label>
        ))}
      </div>
      <h3>Prices</h3>
      {props.itemPicker((id, itemName, price) =>
        setPrices((ps) => (ps.some((p) => p.id === id) ? ps : [...ps, { id, name: itemName, price, input: toMoneyInput(price, currency) }])),
      )}
      <table className="table">
        <thead>
          <tr>
            <th>Item</th>
            <th>Zone price</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {prices.map((p, i) => (
            <tr key={p.id}>
              <td>{p.name}</td>
              <td>
                <input
                  inputMode="decimal"
                  value={p.input}
                  onChange={(e) => setPrices(prices.map((x, j) => (j === i ? { ...x, input: e.target.value } : x)))}
                  aria-label={`Zone price of ${p.name}`}
                />
              </td>
              <td>
                <button className="icon-btn" onClick={() => setPrices(prices.filter((_, j) => j !== i))} aria-label="Remove">
                  ×
                </button>
              </td>
            </tr>
          ))}
          {prices.length === 0 && (
            <tr>
              <td colSpan={3} className="empty">
                No items yet: add the ones that cost differently in this zone.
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
