import type { Business, RetailPaymentMethod, Sale, Store, Unit } from "@pos/api-client";
import { money, qty } from "./format";

/** What a receipt shows. Built from a server Sale, or locally for a sale still in the outbox. */
export interface ReceiptData {
  storeName: string;
  storeAddress: string;
  storePhone: string;
  businessName: string;
  receiptNo: string;
  occurredAt: string;
  timezone?: string;
  cashierName: string;
  currency: string;
  lines: { name: string; quantity: number; unit: Unit; unitPrice: number; discount: number; tax: number; total: number }[];
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  paid: number;
  change: number;
  payments: { method: RetailPaymentMethod; amount: number }[];
  footer: string;
  pricesIncludeTax: boolean;
  pending: boolean;
}

export function receiptFromSale(sale: Sale, store: Store, business: Business | null): ReceiptData {
  return {
    storeName: store.name,
    storeAddress: store.address,
    storePhone: store.phone,
    businessName: business?.name ?? "",
    receiptNo: sale.receiptNo,
    occurredAt: sale.occurredAt,
    timezone: store.timezone,
    cashierName: sale.cashierName,
    currency: business?.currency ?? "INR",
    lines: sale.lines.map((l) => ({
      name: l.name,
      quantity: l.quantity,
      unit: l.unit,
      unitPrice: l.unitPrice,
      discount: l.discount,
      tax: l.tax,
      total: l.total,
    })),
    subtotal: sale.subtotal,
    discount: sale.discount,
    tax: sale.tax,
    total: sale.total,
    paid: sale.paid,
    change: sale.change,
    payments: sale.payments,
    footer: business?.receiptFooter ?? "",
    pricesIncludeTax: business?.pricesIncludeTax ?? false,
    pending: false,
  };
}

export const methodLabel: Record<RetailPaymentMethod, string> = {
  cash: "Cash",
  card: "Card",
  upi: "UPI",
  other: "Other",
  account: "On account",
  points: "Points",
  voucher: "Voucher",
  exchange: "Exchange",
};

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Self-contained 80 mm receipt HTML for printing (no scripts, inline CSS). */
export function receiptHtml(r: ReceiptData): string {
  const m = (v: number) => esc(money(v, r.currency));
  const when = new Date(r.occurredAt).toLocaleString(undefined, { timeZone: r.timezone });
  const rows = r.lines
    .map(
      (l) => `<tr><td colspan="2">${esc(l.name)}</td></tr>
<tr class="sub"><td>${esc(qty(l.quantity, l.unit))} × ${m(l.unitPrice)}${l.discount ? ` (−${m(l.discount)})` : ""}</td><td class="r">${m(l.total)}</td></tr>`,
    )
    .join("");
  const pays = r.payments.map((p) => `<tr><td>${methodLabel[p.method]}</td><td class="r">${m(p.amount)}</td></tr>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(r.receiptNo)}</title><style>
@page{size:80mm auto;margin:0}
body{width:72mm;margin:0 auto;padding:4mm 0;font:12px/1.35 "Courier New",monospace;color:#000}
h1{font-size:15px;text-align:center;margin:0}
.c{text-align:center}.r{text-align:right;white-space:nowrap}
table{width:100%;border-collapse:collapse}td{padding:1px 0;vertical-align:top}
.sub td{padding-bottom:3px}hr{border:0;border-top:1px dashed #000;margin:6px 0}
.big td{font-size:14px;font-weight:bold}.muted{font-size:11px}
</style></head><body>
<h1>${esc(r.storeName)}</h1>
${r.businessName && r.businessName !== r.storeName ? `<div class="c">${esc(r.businessName)}</div>` : ""}
${r.storeAddress ? `<div class="c muted">${esc(r.storeAddress)}</div>` : ""}
${r.storePhone ? `<div class="c muted">Tel ${esc(r.storePhone)}</div>` : ""}
<hr><table><tr><td>Receipt</td><td class="r">${esc(r.receiptNo)}</td></tr>
<tr><td>Date</td><td class="r">${esc(when)}</td></tr>
${r.cashierName ? `<tr><td>Cashier</td><td class="r">${esc(r.cashierName)}</td></tr>` : ""}</table>
<hr><table>${rows}</table><hr><table>
<tr><td>Subtotal</td><td class="r">${m(r.subtotal)}</td></tr>
${r.discount ? `<tr><td>Discount</td><td class="r">−${m(r.discount)}</td></tr>` : ""}
<tr><td>Tax${r.pricesIncludeTax ? " (incl.)" : ""}</td><td class="r">${m(r.tax)}</td></tr>
<tr class="big"><td>TOTAL</td><td class="r">${m(r.total)}</td></tr></table>
<hr><table>${pays}<tr><td>Paid</td><td class="r">${m(r.paid)}</td></tr>
${r.change ? `<tr><td>Change</td><td class="r">${m(r.change)}</td></tr>` : ""}</table>
${r.pending ? `<hr><div class="c muted">Offline sale – pending sync</div>` : ""}
${r.footer ? `<hr><div class="c">${esc(r.footer).replace(/\n/g, "<br>")}</div>` : ""}
<div class="c muted" style="margin-top:6px">Thank you!</div>
</body></html>`;
}

/** Print via the Electron bridge (silent to the default printer), or a hidden iframe in the browser. */
export async function printReceipt(r: ReceiptData, opts?: { silent?: boolean }): Promise<void> {
  return printHtml(receiptHtml(r), opts);
}

/** Prints a self-contained HTML document (receipt, restaurant bill, kitchen ticket…) on the receipt/default printer. */
export async function printHtml(html: string, opts?: { silent?: boolean }): Promise<void> {
  if (window.pos) {
    const res = await window.pos.printReceipt(html, { silent: opts?.silent ?? true });
    if (!res.ok) throw new Error(res.error || "Printing failed");
    return;
  }
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;width:0;height:0;border:0;right:0;bottom:0";
  frame.srcdoc = html;
  document.body.appendChild(frame);
  await new Promise<void>((resolve) => (frame.onload = () => resolve()));
  frame.contentWindow?.focus();
  frame.contentWindow?.print();
  setTimeout(() => frame.remove(), 1000);
}

/** Escapes text for the printed HTML documents. */
export const escapeHtml = esc;
