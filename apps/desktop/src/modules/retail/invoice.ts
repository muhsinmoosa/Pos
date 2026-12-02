import { qrSvg, type Business, type Refund, type Sale, type SellerInfo, type Store, type TaxAmount } from "@pos/api-client";
import { money, pct, qty } from "../../lib/format";
import type { PrintDoc } from "../../lib/hardware/escpos";
import { printReceiptDoc } from "../../lib/hardware/print";
import { escapeHtml as esc, methodLabel } from "../../lib/receipt";
import { variantLabel } from "./till";

// Retail invoices and credit notes for the 80 mm receipt printer. They print the sale's own snapshot (seller, buyer,
// tax per line and by component), never recomputed. Sales still in the offline outbox have no snapshot: they print
// what the till knows, marked as pending.

export interface InvoiceExtras {
  timezone?: string;
  storePhone?: string;
  footer?: string;
  /** Offline sale waiting to sync: its number and tax split come from the server later. */
  pending?: boolean;
}

/** "Tax invoice" when the seller has a tax ID. */
export const invoiceTitle = (s: Pick<Sale, "seller">) => (s.seller?.taxId ? "Tax invoice" : "Receipt");

/** The seller as printed today, for sales without a server snapshot (offline). */
export function sellerNow(store: Store, business: Business | null): SellerInfo {
  return {
    name: business?.name ?? store.name,
    legalName: business?.legalName || business?.name || "",
    taxId: store.taxId || business?.taxId || "",
    taxIdLabel: business?.taxIdLabel ?? "",
    region: store.region || business?.region || "",
    address: store.address || business?.address || "",
    foodLicence: store.foodLicence || business?.foodLicence || "",
    storeName: store.name,
    storeCode: store.code,
    currency: business?.currency ?? "INR",
    pricesIncludeTax: business?.pricesIncludeTax ?? false,
  };
}

const taxRow = (t: TaxAmount) => `${t.name} ${pct(t.rateBps)}`;

/** A QR code as an inline image (the HTML layout; ESC/POS printers draw their own). */
const qrImg = (text: string, mm = 32) =>
  `<div class="c"><img alt="QR" style="width:${mm}mm;height:${mm}mm" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrSvg(text))}"></div>`;

/** The sale's e-invoice when there is one to print (a failed registration prints nothing until it is retried). */
const einvoiceOf = (sale: Sale) => (sale.einvoice && sale.einvoice.status !== "failed" && (sale.einvoice.irn || sale.einvoice.signedQr) ? sale.einvoice : null);

/** A refund given as a new store credit voucher (vs money put back on the voucher the sale was paid with). */
export const isStoreCredit = (sale: Sale, r: Refund) =>
  r.method === "voucher" && !!r.voucherCode && !sale.payments.some((p) => p.voucherCode === r.voucherCode);

const payLabel = (p: Sale["payments"][number]) =>
  `${methodLabel[p.method]}${p.voucherCode ? ` ${p.voucherCode}` : p.reference ? ` ${p.reference}` : ""}`;

/** Lines of the seller block (shared by invoices and credit notes). */
function sellerHtml(s: SellerInfo | null, fallbackName: string, phone?: string): string {
  const name = s?.legalName || s?.name || fallbackName;
  const out = [`<h1>${esc(name)}</h1>`];
  if (s?.storeName && s.storeName !== name) out.push(`<div class="c">${esc(s.storeName)}</div>`);
  if (s?.address) out.push(`<div class="c muted">${esc(s.address).replace(/\n/g, "<br>")}</div>`);
  if (phone) out.push(`<div class="c muted">Tel ${esc(phone)}</div>`);
  if (s?.taxId) out.push(`<div class="c">${esc(s.taxIdLabel || "Tax ID")}: ${esc(s.taxId)}</div>`);
  if (s?.foodLicence) out.push(`<div class="c muted">Food licence: ${esc(s.foodLicence)}</div>`);
  return out.join("\n");
}

function buyerHtml(sale: Sale): string {
  const rows: string[] = [];
  if (sale.customerName || sale.customerPhone)
    rows.push(`<tr><td>Customer</td><td class="r">${esc([sale.customerName, sale.customerPhone].filter(Boolean).join(" "))}</td></tr>`);
  if (sale.customerTaxId)
    rows.push(`<tr><td>${esc(sale.seller?.taxIdLabel || "Tax ID")}</td><td class="r">${esc(sale.customerTaxId)}</td></tr>`);
  if (sale.placeOfSupply && sale.seller?.taxId)
    rows.push(`<tr><td>Place of supply</td><td class="r">${esc(sale.placeOfSupply)}</td></tr>`);
  return rows.join("");
}

const STYLE = `<style>
@page{size:80mm auto;margin:0}
body{width:72mm;margin:0 auto;padding:4mm 0;font:12px/1.35 "Courier New",monospace;color:#000}
h1{font-size:15px;text-align:center;margin:0}h2{font-size:13px;text-align:center;margin:4px 0;text-transform:uppercase}
.c{text-align:center}.r{text-align:right;white-space:nowrap}
table{width:100%;border-collapse:collapse}td{padding:1px 0;vertical-align:top}
.sub td{padding-bottom:3px}.ind{padding-left:3mm}hr{border:0;border-top:1px dashed #000;margin:6px 0}
.big td{font-size:14px;font-weight:bold}.muted{font-size:11px}
</style>`;

/** Self-contained invoice HTML for the receipt printer. */
export function invoiceHtml(sale: Sale, x: InvoiceExtras = {}): string {
  const cur = sale.seller?.currency ?? "INR";
  const m = (v: number) => esc(money(v, cur));
  const when = new Date(sale.occurredAt).toLocaleString(undefined, { timeZone: x.timezone });
  const rows = sale.lines
    .map((l) => {
      const variant = variantLabel(l.attributes);
      const head = `<tr><td colspan="2">${esc(l.name)}${variant && !l.name.includes(variant) ? ` (${esc(variant)})` : ""}</td></tr>`;
      const how = l.pack
        ? `${qty(l.pack.count)} × ${esc(l.pack.label || `pack of ${qty(l.pack.size)}`)} @ ${m(l.pack.price)}`
        : `${esc(qty(l.quantity, l.unit))} × ${m(l.unitPrice)}`;
      const codes = [l.taxCode, l.taxRateName || (l.taxRateBps ? pct(l.taxRateBps) : "")].filter(Boolean).join(" · ");
      const promos = (l.promotions ?? [])
        .map((p) => `<tr class="muted"><td class="ind">${esc(p.name)}</td><td class="r">−${m(p.amount)}</td></tr>`)
        .join("");
      const disc = l.discount ? `<tr class="muted"><td class="ind">Discount</td><td class="r">−${m(l.discount)}</td></tr>` : "";
      const mrp = l.mrp ? ` MRP ${m(l.mrp)}` : "";
      return `${head}<tr class="sub"><td>${how}${codes ? `<div class="muted">${esc(codes)}${mrp}</div>` : mrp ? `<div class="muted">${mrp}</div>` : ""}</td><td class="r">${m(l.gross)}</td></tr>${promos}${disc}`;
    })
    .join("");
  const tax = sale.taxSummary?.length
    ? sale.taxSummary.map((t) => `<tr><td>${esc(taxRow(t))}</td><td class="r">${m(t.amount)}</td></tr>`).join("")
    : "";
  const pays = sale.payments.map((p) => `<tr><td>${esc(payLabel(p))}</td><td class="r">${m(p.amount)}</td></tr>`).join("");
  const ei = einvoiceOf(sale);
  const einv = ei
    ? `<hr><table>${ei.irn ? `<tr><td>IRN</td><td class="r" style="white-space:normal;word-break:break-all">${esc(ei.irn)}</td></tr>` : ""}
${ei.ackNo ? `<tr><td>Ack no.</td><td class="r">${esc(ei.ackNo)}</td></tr>` : ""}
${ei.ackDate ? `<tr><td>Ack date</td><td class="r">${esc(new Date(ei.ackDate).toLocaleString(undefined, { timeZone: x.timezone }))}</td></tr>` : ""}</table>
${ei.signedQr ? qrImg(ei.signedQr) : ""}`
    : "";
  const otherDisc = sale.discount - (sale.promoDiscount ?? 0) - (sale.billDiscount ?? 0);
  const incl = sale.seller?.pricesIncludeTax ? " (incl.)" : "";
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(sale.receiptNo)}</title>${STYLE}</head><body>
${sellerHtml(sale.seller, "", x.storePhone)}
<hr><h2>${invoiceTitle(sale)}</h2><table>
<tr><td>No.</td><td class="r">${esc(sale.receiptNo)}</td></tr>
<tr><td>Date</td><td class="r">${esc(when)}</td></tr>
${sale.cashierName ? `<tr><td>Cashier</td><td class="r">${esc(sale.cashierName)}</td></tr>` : ""}
${buyerHtml(sale)}</table>
<hr><table>${rows}</table><hr><table>
<tr><td>Subtotal</td><td class="r">${m(sale.subtotal)}</td></tr>
${sale.promoDiscount ? `<tr><td>Offers</td><td class="r">−${m(sale.promoDiscount)}</td></tr>` : ""}
${otherDisc > 0 ? `<tr><td>Item discounts</td><td class="r">−${m(otherDisc)}</td></tr>` : ""}
${sale.billDiscount ? `<tr><td>Bill discount</td><td class="r">−${m(sale.billDiscount)}</td></tr>` : ""}
${tax}
<tr><td>Tax${incl}</td><td class="r">${m(sale.tax)}</td></tr>
${sale.roundOff ? `<tr><td>Round off</td><td class="r">${sale.roundOff > 0 ? "+" : "−"}${m(Math.abs(sale.roundOff))}</td></tr>` : ""}
<tr class="big"><td>TOTAL</td><td class="r">${m(sale.total)}</td></tr></table>
<hr><table>${pays}<tr><td>Paid</td><td class="r">${m(sale.paid)}</td></tr>
${sale.change ? `<tr><td>Change</td><td class="r">${m(sale.change)}</td></tr>` : ""}</table>
${sale.couponCodes?.length ? `<div class="muted">Coupons: ${esc(sale.couponCodes.join(", "))}</div>` : ""}
${sale.pointsEarned ? `<div class="c">You earned ${sale.pointsEarned} points</div>` : ""}
${einv}
${x.pending ? `<hr><div class="c muted">Offline sale – pending sync. Amounts are the till's estimate; the tax split follows on the synced invoice.</div>` : ""}
${x.footer ? `<hr><div class="c">${esc(x.footer).replace(/\n/g, "<br>")}</div>` : ""}
<div class="c muted" style="margin-top:6px">Thank you!</div>
</body></html>`;
}

/** Self-contained credit note HTML for a refund (or the return half of an exchange). */
export function creditNoteHtml(sale: Sale, r: Refund, x: InvoiceExtras = {}): string {
  const cur = sale.seller?.currency ?? "INR";
  const m = (v: number) => esc(money(v, cur));
  const byId = new Map(sale.lines.map((l) => [l.id, l]));
  const rows = r.lines
    .map((rl) => {
      const l = byId.get(rl.lineId);
      return `<tr><td colspan="2">${esc(l?.name ?? "Item")}</td></tr>
<tr class="sub"><td>${esc(qty(rl.quantity, l?.unit))}${l?.taxCode ? ` · ${esc(l.taxCode)}` : ""}${l?.taxRateName ? ` · ${esc(l.taxRateName)}` : ""}</td><td class="r">${m(rl.amount)}</td></tr>`;
    })
    .join("");
  const when = (iso: string) => new Date(iso).toLocaleString(undefined, { timeZone: x.timezone });
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(r.creditNoteNo)}</title>${STYLE}</head><body>
${sellerHtml(sale.seller, "", x.storePhone)}
<hr><h2>Credit note</h2><table>
<tr><td>No.</td><td class="r">${esc(r.creditNoteNo)}</td></tr>
<tr><td>Date</td><td class="r">${esc(when(r.createdAt))}</td></tr>
<tr><td>Against</td><td class="r">${esc(sale.receiptNo)}</td></tr>
<tr><td>Of</td><td class="r">${esc(when(sale.occurredAt))}</td></tr>
${buyerHtml(sale)}</table>
<hr><table>${rows}</table><hr><table>
<tr><td>Taxable</td><td class="r">${m(r.taxable)}</td></tr>
<tr><td>Tax</td><td class="r">${m(r.tax)}</td></tr>
${r.roundOff ? `<tr><td>Round off</td><td class="r">${r.roundOff > 0 ? "+" : "−"}${m(Math.abs(r.roundOff))}</td></tr>` : ""}
<tr class="big"><td>TOTAL</td><td class="r">${m(r.amount)}</td></tr></table>
<hr><table>
${r.credited ? `<tr><td>Put toward exchange</td><td class="r">${m(r.credited)}</td></tr>` : ""}
${r.amount - r.credited > 0 ? `<tr><td>${isStoreCredit(sale, r) ? "Store credit" : methodLabel[r.method]}${r.voucherCode && !isStoreCredit(sale, r) ? ` ${esc(r.voucherCode)}` : ""}</td><td class="r">${m(r.amount - r.credited)}</td></tr>` : ""}
</table>
${r.reason ? `<div class="muted">Reason: ${esc(r.reason)}</div>` : ""}
${isStoreCredit(sale, r) ? `<hr><div class="c">Store credit code</div><h1>${esc(r.voucherCode)}</h1>${qrImg(r.voucherCode, 24)}<div class="c muted">Show this code when you pay.</div>` : ""}
</body></html>`;
}

// The same documents for ESC/POS receipt printers (the HTML above is the fallback for "html" printers).

function sellerDoc(s: SellerInfo | null, phone?: string): Pick<PrintDoc, "title" | "header"> {
  const name = s?.legalName || s?.name || "";
  const header: string[] = [];
  if (s?.storeName && s.storeName !== name) header.push(s.storeName);
  if (s?.address) header.push(...s.address.split("\n"));
  if (phone) header.push(`Tel ${phone}`);
  if (s?.taxId) header.push(`${s.taxIdLabel || "Tax ID"}: ${s.taxId}`);
  if (s?.foodLicence) header.push(`Food licence: ${s.foodLicence}`);
  return { title: [name], header };
}

function buyerMeta(sale: Sale): [string, string][] {
  const out: [string, string][] = [];
  if (sale.customerName || sale.customerPhone) out.push(["Customer", [sale.customerName, sale.customerPhone].filter(Boolean).join(" ")]);
  if (sale.customerTaxId) out.push([sale.seller?.taxIdLabel || "Tax ID", sale.customerTaxId]);
  if (sale.placeOfSupply && sale.seller?.taxId) out.push(["Place of supply", sale.placeOfSupply]);
  return out;
}

export function invoiceDoc(sale: Sale, x: InvoiceExtras = {}): PrintDoc {
  const cur = sale.seller?.currency ?? "INR";
  const m = (v: number) => money(v, cur);
  const ei = einvoiceOf(sale);
  const otherDisc = sale.discount - (sale.promoDiscount ?? 0) - (sale.billDiscount ?? 0);
  const t = (label: string, value: string, bold?: boolean) => ({ label, value, bold });
  const seller = sellerDoc(sale.seller, x.storePhone);
  return {
    title: seller.title,
    header: [...(seller.header ?? []), invoiceTitle(sale).toUpperCase()],
    meta: [
      ["No.", sale.receiptNo],
      ["Date", new Date(sale.occurredAt).toLocaleString(undefined, { timeZone: x.timezone })],
      ...(sale.cashierName ? ([["Cashier", sale.cashierName]] as [string, string][]) : []),
      ...buyerMeta(sale),
    ],
    lines: sale.lines.flatMap((l) => {
      const variant = variantLabel(l.attributes);
      const how = l.pack
        ? `${qty(l.pack.count)} x ${l.pack.label || `pack of ${qty(l.pack.size)}`} @ ${m(l.pack.price)}`
        : `${qty(l.quantity, l.unit)} x ${m(l.unitPrice)}`;
      const codes = [l.taxCode, l.taxRateName || (l.taxRateBps ? pct(l.taxRateBps) : ""), l.mrp ? `MRP ${m(l.mrp)}` : ""].filter(Boolean).join(" . ");
      return [
        { name: `${l.name}${variant && !l.name.includes(variant) ? ` (${variant})` : ""}`, amount: m(l.gross), detail: codes ? `${how}  ${codes}` : how },
        ...(l.promotions ?? []).map((p) => ({ name: `  ${p.name}`, amount: `-${m(p.amount)}` })),
        ...(l.discount ? [{ name: "  Discount", amount: `-${m(l.discount)}` }] : []),
      ];
    }),
    totals: [
      t("Subtotal", m(sale.subtotal)),
      ...(sale.promoDiscount ? [t("Offers", `-${m(sale.promoDiscount)}`)] : []),
      ...(otherDisc > 0 ? [t("Item discounts", `-${m(otherDisc)}`)] : []),
      ...(sale.billDiscount ? [t("Bill discount", `-${m(sale.billDiscount)}`)] : []),
      ...(sale.taxSummary ?? []).map((x) => t(taxRow(x), m(x.amount))),
      t(`Tax${sale.seller?.pricesIncludeTax ? " (incl.)" : ""}`, m(sale.tax)),
      ...(sale.roundOff ? [t("Round off", `${sale.roundOff > 0 ? "+" : "-"}${m(Math.abs(sale.roundOff))}`)] : []),
      t("TOTAL", m(sale.total), true),
      ...sale.payments.map((p) => t(payLabel(p), m(p.amount))),
      t("Paid", m(sale.paid)),
      ...(sale.change ? [t("Change", m(sale.change))] : []),
    ],
    footer: [
      ...(sale.couponCodes?.length ? [`Coupons: ${sale.couponCodes.join(", ")}`] : []),
      ...(sale.pointsEarned ? [`You earned ${sale.pointsEarned} points`] : []),
      ...(ei?.irn ? [`IRN ${ei.irn}`] : []),
      ...(ei?.ackNo ? [`Ack no. ${ei.ackNo}${ei.ackDate ? ` . ${new Date(ei.ackDate).toLocaleString(undefined, { timeZone: x.timezone })}` : ""}`] : []),
      ...(x.pending ? ["Offline sale - pending sync. Amounts are the till's estimate."] : []),
      ...(x.footer ? x.footer.split("\n") : []),
      "Thank you!",
    ],
    qr: ei?.signedQr || undefined,
  };
}

export function creditNoteDoc(sale: Sale, r: Refund, x: InvoiceExtras = {}): PrintDoc {
  const cur = sale.seller?.currency ?? "INR";
  const m = (v: number) => money(v, cur);
  const byId = new Map(sale.lines.map((l) => [l.id, l]));
  const when = (iso: string) => new Date(iso).toLocaleString(undefined, { timeZone: x.timezone });
  const credit = isStoreCredit(sale, r);
  const back = r.amount - r.credited;
  const seller = sellerDoc(sale.seller, x.storePhone);
  return {
    title: seller.title,
    header: [...(seller.header ?? []), "CREDIT NOTE"],
    meta: [["No.", r.creditNoteNo], ["Date", when(r.createdAt)], ["Against", sale.receiptNo], ["Of", when(sale.occurredAt)], ...buyerMeta(sale)],
    lines: r.lines.map((rl) => {
      const l = byId.get(rl.lineId);
      return { name: l?.name ?? "Item", amount: m(rl.amount), detail: [qty(rl.quantity, l?.unit), l?.taxCode, l?.taxRateName].filter(Boolean).join(" . ") };
    }),
    totals: [
      { label: "Taxable", value: m(r.taxable) },
      { label: "Tax", value: m(r.tax) },
      ...(r.roundOff ? [{ label: "Round off", value: `${r.roundOff > 0 ? "+" : "-"}${m(Math.abs(r.roundOff))}` }] : []),
      { label: "TOTAL", value: m(r.amount), bold: true },
      ...(r.credited ? [{ label: "Put toward exchange", value: m(r.credited) }] : []),
      ...(back > 0 ? [{ label: credit ? "Store credit" : `${methodLabel[r.method]}${r.voucherCode ? ` ${r.voucherCode}` : ""}`, value: m(back) }] : []),
    ],
    footer: [...(r.reason ? [`Reason: ${r.reason}`] : []), ...(credit ? ["Store credit code", r.voucherCode, "Show this code when you pay."] : [])],
    qr: credit ? r.voucherCode : undefined,
  };
}

/** Prints an invoice on the receipt printer (ESC/POS or the HTML layout); cash opens the drawer. */
export const printInvoice = (sale: Sale, x?: InvoiceExtras, opts?: { cash?: boolean }) =>
  printReceiptDoc(invoiceDoc(sale, x), () => invoiceHtml(sale, x), opts);
/** Prints a credit note; money given back in cash opens the drawer. */
export const printCreditNote = (sale: Sale, r: Refund, x?: InvoiceExtras, opts?: { cash?: boolean }) =>
  printReceiptDoc(creditNoteDoc(sale, r, x), () => creditNoteHtml(sale, r, x), opts);

/** Cash changed hands on this sale (the drawer opens). */
export const tookCash = (sale: Sale) => sale.payments.some((p) => p.method === "cash" && p.amount > 0);
/** Cash went back on this refund. */
export const gaveCash = (r: Refund) => r.method === "cash" && r.amount - r.credited > 0;
