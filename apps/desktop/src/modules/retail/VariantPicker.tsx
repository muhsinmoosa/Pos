import type { CatalogItem } from "@pos/api-client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Modal } from "../../components/Modal";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { money, qty } from "../../lib/format";

/** A parent product was picked: choose which of its variants to sell (cached catalog first, else the server). */
export function VariantPicker({
  sid,
  parent,
  items,
  currency,
  onPick,
  onClose,
}: {
  sid: string;
  parent: CatalogItem;
  items: CatalogItem[];
  currency: string;
  onPick: (v: CatalogItem) => void;
  onClose: () => void;
}) {
  const cached = items.filter((i) => i.parentId === parent.id);
  const remote = useQuery({
    queryKey: ["variants", sid, parent.id],
    queryFn: () => api.retail.catalog(sid, { parentId: parent.id, limit: 200 }),
    enabled: cached.length === 0,
  });
  const variants = cached.length ? cached : remote.data?.items ?? [];
  const options = parent.variantOptions?.length ? parent.variantOptions : [...new Set(variants.flatMap((v) => Object.keys(v.attributes ?? {})))];
  const [hi, setHi] = useState(0);
  const sorted = [...variants].sort((a, b) =>
    options.map((o) => a.attributes?.[o] ?? "").join("\u0000").localeCompare(options.map((o) => b.attributes?.[o] ?? "").join("\u0000"), undefined, { numeric: true }),
  );

  return (
    <Modal title={`${parent.name} — choose a variant`} onClose={onClose} wide>
      <div
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") (e.preventDefault(), setHi((h) => Math.min(h + 1, sorted.length - 1)));
          else if (e.key === "ArrowUp") (e.preventDefault(), setHi((h) => Math.max(h - 1, 0)));
          else if (e.key === "Enter" && sorted[hi]) (e.preventDefault(), onPick(sorted[hi]));
        }}
      >
        <ErrorBanner error={remote.error} />
        {remote.isLoading && cached.length === 0 && <p className="muted">Loading variants…</p>}
        <table className="table compact">
          <thead>
            <tr>
              {options.map((o) => (
                <th key={o}>{o}</th>
              ))}
              <th>Barcode</th>
              <th className="num">Stock</th>
              <th className="num">Price</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {sorted.map((v, i) => (
              <tr key={v.id} className={`clickable${i === hi ? " selected" : ""}`} onMouseEnter={() => setHi(i)} onClick={() => onPick(v)}>
                {options.map((o) => (
                  <td key={o} className="strong">
                    {v.attributes?.[o] ?? ""}
                  </td>
                ))}
                <td className="mono muted">{v.barcode || v.sku}</td>
                <td className={`num ${v.stock <= 0 ? "error-text" : ""}`}>{qty(v.stock, v.unit)}</td>
                <td className="num">{money(v.storePrice, currency)}</td>
                <td>
                  <button className="small primary" autoFocus={i === 0}>
                    Add
                  </button>
                </td>
              </tr>
            ))}
            {!remote.isLoading && sorted.length === 0 && (
              <tr>
                <td colSpan={options.length + 4} className="empty">
                  No variants of this product are on sale.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </Modal>
  );
}
