// Invoices, receipts and credit notes as plain data, text and HTML. Pure (type imports only, no React Native), so
// it is unit-tested with node (test/invoice.test.ts). Everything printed comes from the sale's invoice snapshot;
// nothing is recomputed here. Formatting (money, quantities, dates) is passed in.
import type { AppliedPromotion, Refund, RetailPaymentMethod, Sale, SellerInfo, TaxAmount, Unit } from "@pos/api-client";

export interface InvoiceFormat {
  money: (minor: number) => string;
  qty: (q: number, unit?: Unit) => string;
  dateTime: (iso: string) => string;
  /** An SVG QR code for the e-invoice's signed QR in HTML (left out when not given). */
  qrSvg?: (text: string) => string;
}

/** A payment as printed: vouchers with their code, card/UPI with the reference. */
export interface InvoicePayment {
  method: RetailPaymentMethod;
  amount: number;
  reference?: string;
  voucherCode?: string;
}

/** The e-invoice registration printed on the invoice (India IRN + signed QR, Saudi ZATCA QR). */
export interface InvoiceEInvoice {
  status: string;
  irn: string;
  ackNo: string;
  ackDate: string | null;
  signedQr: string;
}

export interface InvoiceLine {
  name: string;
  attributes: Record<string, string>;
  /** Base units (packs: pack.count packs of pack.size). */
  quantity: number;
  unit: Unit;
  unitPrice: number;
  pack: { label: string; size: number; count: number; price: number } | null;
  mrp: number | null;
  taxCode: string;
  taxRateName: string;
  promotions: AppliedPromotion[];
  /** Typed at the till for this line. */
  discount: number;
  tax: number;
  total: number;
}

/** What a receipt, tax invoice or credit note prints. Built from a server Sale/Refund, or a sale queued offline. */
export interface InvoiceDoc {
  kind: "invoice" | "credit_note";
  /** Receipt no. (credit notes: the credit note no.). */
  number: string;
  /** Credit notes: the invoice they reverse. */
  against?: string;
  reason?: string;
  /** Queued offline: numbers and totals are estimates until synced. */
  pending: boolean;
  occurredAt: string;
  cashierName?: string;
  seller: SellerInfo;
  /** Phone of the store (not in the sale snapshot). */
  storePhone?: string;
  customerName: string;
  customerPhone: string;
  customerTaxId: string;
  placeOfSupply: string;
  lines: InvoiceLine[];
  subtotal: number;
  promoDiscount: number;
  billDiscount: number;
  /** Every discount (promotions + lines + bill). */
  discount: number;
  /** Credit notes: the taxable value returned. */
  taxable?: number;
  tax: number;
  taxSummary: TaxAmount[];
  roundOff: number;
  total: number;
  payments: InvoicePayment[];
  paid: number;
  change: number;
  refunded: number;
  couponCodes: string[];
  /** Loyalty points the customer earned (sales). */
  pointsEarned?: number;
  einvoice?: InvoiceEInvoice | null;
  /** The sale or refund id (for "Send bill"); not set on offline receipts. */
  refId?: string;
  customerId?: string | null;
  footer: string;
}

const methodLabels: Record<RetailPaymentMethod, string> = {
  cash: "Cash",
  card: "Card",
  upi: "UPI",
  other: "Other",
  account: "On account",
  exchange: "Exchange credit",
  points: "Points",
  voucher: "Voucher",
};
export const paymentLabel = (m: RetailPaymentMethod | string) => methodLabels[m as RetailPaymentMethod] ?? m;

/** "Tax invoice" when the seller is registered for tax, else "Receipt"; "Credit note" for refunds. */
export function docTitle(d: Pick<InvoiceDoc, "kind" | "seller">): string {
  if (d.kind === "credit_note") return "Credit note";
  return d.seller.taxId ? "Tax invoice" : "Receipt";
}

export const percent = (bps: number) => `${Number((bps / 100).toFixed(2))}%`;
export const componentLabel = (c: TaxAmount) => `${c.name} ${percent(c.rateBps)}`;
const attrText = (a: Record<string, string>) =>
  Object.entries(a)
    .map(([k, v]) => `${k}: ${v}`)
    .join(", ");

/** The seller block when a sale has no snapshot (old sales, offline receipts): from the business and store. */
export function sellerFrom(
  business: {
    name: string;
    legalName: string;
    taxId: string;
    taxIdLabel: string;
    region: string;
    address: string;
    foodLicence: string;
    currency: string;
    pricesIncludeTax: boolean;
  } | null,
  store: { name: string; code: string; address: string; taxId: string; region: string; foodLicence: string },
): SellerInfo {
  return {
    name: business?.name ?? store.name,
    legalName: business?.legalName ?? "",
    taxId: store.taxId || business?.taxId || "",
    taxIdLabel: business?.taxIdLabel ?? "",
    region: store.region || business?.region || "",
    address: store.address || business?.address || "",
    foodLicence: store.foodLicence || business?.foodLicence || "",
    storeName: store.name,
    storeCode: store.code,
    currency: business?.currency ?? "",
    pricesIncludeTax: business?.pricesIncludeTax ?? true,
  };
}

export function docFromSale(sale: Sale, fallbackSeller: SellerInfo, footer = ""): InvoiceDoc {
  return {
    kind: "invoice",
    number: sale.receiptNo,
    pending: false,
    occurredAt: sale.occurredAt,
    cashierName: sale.cashierName,
    seller: sale.seller ?? fallbackSeller,
    customerName: sale.customerName,
    customerPhone: sale.customerPhone,
    customerTaxId: sale.customerTaxId,
    placeOfSupply: sale.placeOfSupply,
    lines: sale.lines.map((l) => ({
      name: l.name,
      attributes: l.attributes ?? {},
      quantity: l.quantity,
      unit: l.unit,
      unitPrice: l.unitPrice,
      pack: l.pack,
      mrp: l.mrp,
      taxCode: l.taxCode,
      taxRateName: l.taxRateName,
      promotions: l.promotions ?? [],
      discount: l.discount,
      tax: l.tax,
      total: l.total,
    })),
    subtotal: sale.subtotal,
    promoDiscount: sale.promoDiscount,
    billDiscount: sale.billDiscount,
    discount: sale.discount,
    tax: sale.tax,
    taxSummary: sale.taxSummary ?? [],
    roundOff: sale.roundOff,
    total: sale.total,
    payments: sale.payments.map((p) => ({
      method: p.method,
      amount: p.amount,
      reference: p.reference,
      ...(p.voucherCode ? { voucherCode: p.voucherCode } : {}),
    })),
    paid: sale.paid,
    change: sale.change,
    refunded: sale.refunded,
    couponCodes: sale.couponCodes ?? [],
    pointsEarned: sale.pointsEarned ?? 0,
    einvoice: einvoiceOf(sale.einvoice),
    refId: sale.id,
    customerId: sale.customerId,
    footer,
  };
}

function einvoiceOf(e: Sale["einvoice"]): InvoiceEInvoice | null {
  if (!e) return null;
  return { status: e.status, irn: e.irn, ackNo: e.ackNo, ackDate: e.ackDate, signedQr: e.signedQr };
}

/** A refund's credit note: the returned lines of the sale with the refund's own amounts. */
export function docFromRefund(sale: Sale, refund: Refund, fallbackSeller: SellerInfo, footer = ""): InvoiceDoc {
  const byId = new Map(sale.lines.map((l) => [l.id, l]));
  const lines: InvoiceLine[] = refund.lines.flatMap((rl) => {
    const l = byId.get(rl.lineId);
    if (!l) return [];
    return [
      {
        name: l.name,
        attributes: l.attributes ?? {},
        quantity: rl.quantity,
        unit: l.unit,
        unitPrice: l.unitPrice,
        pack: null,
        mrp: null,
        taxCode: l.taxCode,
        taxRateName: l.taxRateName,
        promotions: [],
        discount: 0,
        tax: rl.tax,
        total: rl.amount,
      },
    ];
  });
  return {
    kind: "credit_note",
    number: refund.creditNoteNo,
    against: sale.receiptNo,
    reason: refund.reason,
    pending: false,
    occurredAt: refund.createdAt,
    seller: sale.seller ?? fallbackSeller,
    customerName: sale.customerName,
    customerPhone: sale.customerPhone,
    customerTaxId: sale.customerTaxId,
    placeOfSupply: sale.placeOfSupply,
    lines,
    subtotal: refund.taxable + refund.tax,
    promoDiscount: 0,
    billDiscount: 0,
    discount: 0,
    taxable: refund.taxable,
    tax: refund.tax,
    taxSummary: [],
    roundOff: refund.roundOff,
    total: refund.amount,
    payments: [
      { method: refund.method, amount: refund.amount - refund.credited, ...(refund.voucherCode ? { voucherCode: refund.voucherCode } : {}) },
    ].filter((p) => p.amount > 0),
    paid: 0,
    change: 0,
    refunded: 0,
    couponCodes: [],
    refId: refund.id,
    customerId: sale.customerId,
    footer,
  };
}

/** Line discounts typed at the till (every discount minus promotions and the bill discount). */
export const lineDiscounts = (d: InvoiceDoc) => Math.max(0, d.discount - d.promoDiscount - d.billDiscount);

/** One line's detail: "2 x Case of 12 @ 100.00", "1.25 kg x 80.00". */
export function lineDetail(l: InvoiceLine, f: InvoiceFormat): string {
  if (l.pack) return `${l.pack.count} x ${l.pack.label || `pack of ${l.pack.size}`} @ ${f.money(l.pack.price)}`;
  return `${f.qty(l.quantity, l.unit)} x ${f.money(l.unitPrice)}`;
}

/** "Voucher GV-7K2P", "UPI (UTR1)". */
export const paymentText = (p: InvoicePayment) =>
  `${paymentLabel(p.method)}${p.voucherCode ? ` ${p.voucherCode}` : ""}${p.reference ? ` (${p.reference})` : ""}`;

/** The totals block as label/value rows, shared by text, HTML and the on-screen view. */
export function totalRows(d: InvoiceDoc, f: InvoiceFormat): { label: string; value: string; strong?: boolean }[] {
  const rows: { label: string; value: string; strong?: boolean }[] = [];
  const neg = (n: number) => `-${f.money(n)}`;
  if (d.kind === "credit_note") {
    if (d.taxable != null) rows.push({ label: "Taxable value", value: f.money(d.taxable) });
    rows.push({ label: "Tax", value: f.money(d.tax) });
    if (d.roundOff) rows.push({ label: "Round-off", value: f.money(d.roundOff) });
    rows.push({ label: "CREDIT TOTAL", value: f.money(d.total), strong: true });
    for (const p of d.payments) rows.push({ label: `Refunded: ${paymentText(p)}`, value: f.money(p.amount) });
    if (d.total - d.payments.reduce((a, p) => a + p.amount, 0) > 0)
      rows.push({ label: "Toward exchange", value: f.money(d.total - d.payments.reduce((a, p) => a + p.amount, 0)) });
    return rows;
  }
  rows.push({ label: "Subtotal", value: f.money(d.subtotal) });
  if (d.promoDiscount) rows.push({ label: "Promotions", value: neg(d.promoDiscount) });
  if (lineDiscounts(d)) rows.push({ label: "Line discounts", value: neg(lineDiscounts(d)) });
  if (d.billDiscount) rows.push({ label: "Bill discount", value: neg(d.billDiscount) });
  const incl = d.seller.pricesIncludeTax ? " (incl.)" : "";
  if (d.taxSummary.length) {
    for (const c of d.taxSummary) rows.push({ label: `${componentLabel(c)}${incl}`, value: f.money(c.amount) });
  } else if (d.tax || !d.pending) {
    rows.push({ label: `Tax${incl}`, value: f.money(d.tax) });
  }
  if (d.roundOff) rows.push({ label: "Round-off", value: f.money(d.roundOff) });
  rows.push({ label: "TOTAL", value: f.money(d.total), strong: true });
  for (const p of d.payments) rows.push({ label: paymentText(p), value: f.money(p.amount) });
  if (d.change) rows.push({ label: "Change", value: f.money(d.change) });
  if (d.refunded) rows.push({ label: "Refunded", value: neg(d.refunded) });
  return rows;
}

/** Header lines (seller and buyer) shared by text and HTML. */
export function headerLines(d: InvoiceDoc, f: InvoiceFormat): { seller: string[]; doc: string[]; buyer: string[] } {
  const s = d.seller;
  const seller = [
    s.legalName && s.legalName !== s.name ? `${s.name} (${s.legalName})` : s.name,
    s.storeName && s.storeName !== s.name ? s.storeName : "",
    s.address,
    d.storePhone ? `Tel ${d.storePhone}` : "",
    s.taxId ? `${s.taxIdLabel || "Tax ID"}: ${s.taxId}` : "",
    s.foodLicence ? `Food licence: ${s.foodLicence}` : "",
  ].filter(Boolean);
  const doc = [
    `${docTitle(d)} ${d.number}${d.pending ? " (pending sync)" : ""}`,
    d.against ? `Against invoice ${d.against}` : "",
    f.dateTime(d.occurredAt),
    d.cashierName ? `Cashier: ${d.cashierName}` : "",
    d.reason ? `Reason: ${d.reason}` : "",
  ].filter(Boolean);
  const buyer = [
    d.customerName ? `Bill to: ${d.customerName}` : "",
    d.customerPhone ? `Phone: ${d.customerPhone}` : "",
    d.customerTaxId ? `${s.taxIdLabel || "Tax ID"}: ${d.customerTaxId}` : "",
    d.placeOfSupply && (s.taxId || d.customerTaxId) ? `Place of supply: ${d.placeOfSupply}` : "",
  ].filter(Boolean);
  return { seller, doc, buyer };
}

/** Sub-lines printed under a line: variant, pack/qty x price, tax code and rate, MRP, promotions, discount. */
export function lineNotes(l: InvoiceLine, f: InvoiceFormat): string[] {
  const out: string[] = [];
  if (Object.keys(l.attributes).length) out.push(attrText(l.attributes));
  out.push(lineDetail(l, f));
  const tax = [l.taxCode ? `Code ${l.taxCode}` : "", l.taxRateName].filter(Boolean).join(" · ");
  if (tax) out.push(tax);
  if (l.mrp != null) out.push(`MRP ${f.money(l.mrp)}`);
  for (const p of l.promotions) out.push(`${p.name} -${f.money(p.amount)}`);
  if (l.discount) out.push(`Discount -${f.money(l.discount)}`);
  return out;
}

/** Lines after the totals: coupons, points earned and the e-invoice registration (its QR is drawn separately). */
export function noteLines(d: InvoiceDoc, f: InvoiceFormat): string[] {
  const out: string[] = [];
  if (d.couponCodes.length) out.push(`Coupons: ${d.couponCodes.join(", ")}`);
  if (d.pointsEarned) out.push(`Points earned: ${d.pointsEarned}`);
  const e = d.einvoice;
  if (e && e.status !== "failed") {
    if (e.irn) out.push(`IRN: ${e.irn}`);
    if (e.ackNo) out.push(`Ack no: ${e.ackNo}${e.ackDate ? ` · ${f.dateTime(e.ackDate)}` : ""}`);
    if (e.status === "cancelled") out.push("E-invoice cancelled");
  }
  return out;
}

/** The e-invoice QR to print, if any. */
export const einvoiceQr = (d: InvoiceDoc) => (d.einvoice && d.einvoice.status !== "failed" ? d.einvoice.signedQr : "");

const WIDTH = 40;
const rule = "-".repeat(WIDTH);
function lr(left: string, right: string, width = WIDTH): string {
  const gap = width - left.length - right.length;
  return gap >= 1 ? left + " ".repeat(gap) + right : `${left} ${right}`;
}

/** Plain text (for Share): 40 columns. */
export function invoiceText(d: InvoiceDoc, f: InvoiceFormat): string {
  const h = headerLines(d, f);
  const out: string[] = [...h.seller, rule, ...h.doc];
  if (h.buyer.length) out.push(rule, ...h.buyer);
  out.push(rule);
  for (const l of d.lines) {
    const notes = lineNotes(l, f);
    out.push(lr(l.name, f.money(l.total)));
    for (const n of notes) out.push(`  ${n}`);
  }
  out.push(rule);
  for (const r of totalRows(d, f)) out.push(lr(r.label, r.value));
  out.push(...noteLines(d, f));
  if (d.pending) out.push("", "Saved offline: totals are estimates until it syncs.");
  if (d.footer) out.push("", d.footer);
  return out.join("\n");
}

// IRNs are 64 hex characters: let them break in narrow receipts.
const wrapLong = (s: string) => s.replace(/(\S{32})(?=\S)/g, "$1\u200b");
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** HTML for expo-print (receipt width). */
export function invoiceHtml(d: InvoiceDoc, f: InvoiceFormat): string {
  const h = headerLines(d, f);
  const p = (lines: string[], cls = "") => lines.map((x) => `<p${cls ? ` class="${cls}"` : ""}>${esc(x)}</p>`).join("");
  const rows = d.lines
    .map(
      (l) =>
        `<tr><td>${esc(l.name)}<br><small>${lineNotes(l, f).map(esc).join("<br>")}</small></td><td class="r">${esc(
          f.money(l.total),
        )}</td></tr>`,
    )
    .join("");
  const totals = totalRows(d, f)
    .map((r) => `<tr${r.strong ? ' class="b"' : ""}><td>${esc(r.label)}</td><td class="r">${esc(r.value)}</td></tr>`)
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    body{font-family:-apple-system,Roboto,sans-serif;width:72mm;margin:0 auto;font-size:11px;color:#111}
    h1{font-size:15px;text-align:center;margin:8px 0 2px} p{text-align:center;margin:2px 0} .l{text-align:left}
    table{width:100%;border-collapse:collapse} td{padding:3px 0;vertical-align:top} .r{text-align:right;white-space:nowrap}
    .b td{font-weight:bold;font-size:13px} .qr{width:44mm;margin:6px auto} .qr svg{width:100%;height:auto} hr{border:0;border-top:1px dashed #999} small{color:#444}
  </style></head><body>
    <h1>${esc(h.seller[0] ?? "")}</h1>${p(h.seller.slice(1))}
    <hr><p><b>${esc(h.doc[0] ?? "")}</b></p>${p(h.doc.slice(1))}
    ${h.buyer.length ? `<hr>${p(h.buyer, "l")}` : ""}<hr>
    <table>${rows}</table><hr>
    <table>${totals}</table>
    ${p(noteLines(d, f).map(wrapLong))}
    ${einvoiceQr(d) && f.qrSvg ? `<div class="qr">${f.qrSvg(einvoiceQr(d))}</div>` : ""}
    ${d.pending ? "<p>Saved offline: totals are estimates until it syncs.</p>" : ""}
    ${d.footer ? `<hr><p>${esc(d.footer)}</p>` : ""}
  </body></html>`;
}
