import type { Product } from "@pos/api-client";
import { useState } from "react";
import { Modal } from "../../components/Modal";
import { errorMessage } from "../../lib/api";
import { money } from "../../lib/format";
import { escapeHtml as esc, printHtml } from "../../lib/receipt";
import { barcodeSvg, encodeBarcode, fitModuleMm } from "./barcode";
import { DocPreview } from "./InvoiceView";
import { variantLabel } from "./till";

// Barcode stickers and shelf labels from the Products page, one label per printed page (label printers feed
// one label per page). Bars are inline SVG sized in mm, so they print at the scanner's expected size.

export interface LabelPreset {
  id: string;
  name: string;
  w: number;
  h: number;
  /** Font sizes (pt) of the name and the price, and the bar height (mm). */
  namePt: number;
  pricePt: number;
  barMm: number;
}

export const LABEL_PRESETS: LabelPreset[] = [
  { id: "38x25", name: "38 × 25 mm sticker", w: 38, h: 25, namePt: 6.5, pricePt: 9, barMm: 9 },
  { id: "50x25", name: "50 × 25 mm sticker", w: 50, h: 25, namePt: 7.5, pricePt: 10, barMm: 10 },
  { id: "100x50", name: "100 × 50 mm shelf label", w: 100, h: 50, namePt: 14, pricePt: 28, barMm: 13 },
];

export interface LabelItem {
  product: Product;
  copies: number;
}

/** Self-contained HTML: every copy of every product, one label per page. */
export function labelsHtml(items: LabelItem[], preset: LabelPreset, currency: string, o: { price: boolean }): string {
  const pad = preset.h >= 40 ? 3 : 1.2;
  const one = (p: Product) => {
    const variant = variantLabel(p.attributes);
    const name = variant && !p.name.includes(variant) ? `${p.name} (${variant})` : p.name;
    const code = p.barcode || p.sku;
    const bars = code ? encodeBarcode(code) : null;
    const svg = bars ? barcodeSvg(bars, { moduleMm: fitModuleMm(bars, preset.w - 2 * pad), heightMm: preset.barMm }) : "";
    const mrp = p.mrp ? `<span class="mrp">MRP ${esc(money(p.mrp, currency))}</span>` : "";
    return `<div class="label"><div class="name">${esc(name)}</div>
${o.price ? `<div class="price">${esc(money(p.price, currency))}${p.unit !== "each" ? `<small>/${esc(p.unit)}</small>` : ""} ${mrp}</div>` : mrp ? `<div>${mrp}</div>` : ""}
${svg ? `<div class="bars">${svg}<div class="code">${esc(bars!.text)}</div></div>` : ""}</div>`;
  };
  const body = items.flatMap((it) => Array.from({ length: Math.max(0, it.copies) }, () => one(it.product))).join("\n");
  return `<!doctype html><html><head><meta charset="utf-8"><title>Labels</title><style>
@page{size:${preset.w}mm ${preset.h}mm;margin:0}
*{box-sizing:border-box}body{margin:0;font-family:Arial,Helvetica,sans-serif;color:#000}
.label{width:${preset.w}mm;height:${preset.h}mm;padding:${pad}mm;overflow:hidden;display:flex;flex-direction:column;justify-content:space-between;page-break-after:always;break-after:page}
.name{font-size:${preset.namePt}pt;font-weight:bold;line-height:1.1;max-height:${preset.namePt * 2.4}pt;overflow:hidden}
.price{font-size:${preset.pricePt}pt;font-weight:bold;line-height:1}.price small{font-size:50%;font-weight:normal}
.mrp{font-size:${Math.max(6, preset.namePt * 0.8)}pt;font-weight:normal;text-decoration:line-through}
.bars{text-align:center;line-height:0}.bars svg{display:block;margin:0 auto}
.code{font:${Math.max(6, preset.namePt * 0.85)}pt/1.1 "Courier New",monospace;letter-spacing:.5px}
@media screen{body{background:#eee;padding:4px}.label{background:#fff;margin:0 auto 4px;border:1px dashed #999}}
</style></head><body>${body}</body></html>`;
}

/** Choose copies and a label size, preview, print (to a printer the user picks: usually the label printer). */
export function LabelsModal({ products, currency, onClose }: { products: Product[]; currency: string; onClose: () => void }) {
  const [copies, setCopies] = useState<Record<string, string>>({});
  const [presetId, setPresetId] = useState("38x25");
  const [price, setPrice] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const preset = LABEL_PRESETS.find((p) => p.id === presetId)!;
  const items = products.map((p) => ({ product: p, copies: Math.max(0, Math.floor(Number(copies[p.id] ?? "1")) || 0) }));
  const html = labelsHtml(items, preset, currency, { price });
  const count = items.reduce((s, i) => s + i.copies, 0);
  const noCode = products.filter((p) => !p.barcode && !p.sku);

  return (
    <Modal
      title="Print labels"
      onClose={onClose}
      wide
      footer={
        <>
          {err && <span className="error-text">{err}</span>}
          <div className="spacer" />
          <button onClick={onClose}>Close</button>
          <button
            className="primary"
            disabled={!count || busy}
            onClick={async () => {
              setBusy(true);
              setErr(null);
              try {
                await printHtml(html, { silent: false });
              } catch (e) {
                setErr(errorMessage(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Printing…" : `Print ${count} label${count === 1 ? "" : "s"}`}
          </button>
        </>
      }
    >
      <div className="grid2 top">
        <div>
          <div className="form-grid">
            <label className="field">
              <span>Label size</span>
              <select value={presetId} onChange={(e) => setPresetId(e.target.value)}>
                {LABEL_PRESETS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="check">
              <input type="checkbox" checked={price} onChange={(e) => setPrice(e.target.checked)} />
              Show the price
            </label>
          </div>
          <table className="table compact">
            <thead>
              <tr>
                <th>Product</th>
                <th className="num">Copies</th>
              </tr>
            </thead>
            <tbody>
              {products.map((p) => (
                <tr key={p.id}>
                  <td>
                    {p.name}
                    <div className="muted small mono">{p.barcode || p.sku || "no barcode"}</div>
                  </td>
                  <td className="num">
                    <input
                      className="qty-input"
                      inputMode="numeric"
                      value={copies[p.id] ?? "1"}
                      onChange={(e) => setCopies((c) => ({ ...c, [p.id]: e.target.value.replace(/\D/g, "") }))}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {noCode.length > 0 && <p className="muted small">{noCode.length} product(s) have no barcode or SKU: their labels have no bars.</p>}
          <p className="muted small">Prices are the catalog prices, not a store's own price.</p>
        </div>
        <DocPreview html={html} title="Label preview" height={420} />
      </div>
    </Modal>
  );
}
