import type { InvoiceSeller, OrderLine, RestaurantCreditNote, RestaurantInvoice, RestaurantOrder, Store } from "@pos/api-client";
import { api } from "../../lib/api";
import { dateTime, money, pct, qty } from "../../lib/format";
import { printKitchenDoc, printReceiptDoc } from "../../lib/hardware/print";
import type { PrintDoc } from "../../lib/hardware/escpos";
import { escapeHtml as esc } from "../../lib/receipt";
import { orderPlace, payLabel, typeLabel } from "./common";

/** A line's options as one text: "Half · Raita, Boiled egg · Fries + Cola". */
export function lineDetail(l: Pick<OrderLine, "modifiers" | "parts">): string {
  const parts = [l.modifiers.map((x) => x.name).join(", "), l.parts.map((p) => (p.quantity !== 1 ? `${qty(p.quantity)} × ${p.name}` : p.name)).join(" + ")];
  return parts.filter(Boolean).join(" · ");
}

/** Bill lines: live lines merged by dish, options and price (a dish sent in two KOTs prints once). */
export function billLines(o: RestaurantOrder) {
  const out: { name: string; detail: string; quantity: number; unitPrice: number; amount: number }[] = [];
  for (const l of o.lines) {
    if (l.voided) continue;
    const detail = lineDetail(l);
    const same = out.find((x) => x.name === l.name && x.detail === detail && x.unitPrice === l.unitPrice);
    if (same) {
      same.quantity += l.quantity;
      same.amount += l.amount;
    } else out.push({ name: l.name, detail, quantity: l.quantity, unitPrice: l.unitPrice, amount: l.amount });
  }
  return out;
}

const CSS = `@page{size:80mm auto;margin:0}
body{width:72mm;margin:0 auto;padding:4mm 0;font:12px/1.35 "Courier New",monospace;color:#000}
h1{font-size:15px;text-align:center;margin:0}h2{font-size:18px;text-align:center;margin:2px 0}
.c{text-align:center}.r{text-align:right;white-space:nowrap}
table{width:100%;border-collapse:collapse}td{padding:1px 0;vertical-align:top}
hr{border:0;border-top:1px dashed #000;margin:6px 0}.big td{font-size:14px;font-weight:bold}.muted{font-size:11px}
.q{font-size:16px;font-weight:bold;width:3em}.item{font-size:15px;font-weight:bold}.note{font-style:italic;padding-left:3em}
.void{text-decoration:line-through}`;

/** The seller's lines under the outlet name, on printed bills, credit notes and the on-screen preview. */
export function sellerLines(seller: InvoiceSeller, store: Pick<Store, "name" | "address" | "phone">): string[] {
  const head: string[] = [];
  if (seller.legalName && seller.legalName !== store.name) head.push(seller.legalName);
  if (seller.address || store.address) head.push(store.address || seller.address);
  if (store.phone) head.push(`Tel ${store.phone}`);
  if (seller.taxId) head.push(`${seller.taxIdLabel || "Tax ID"}: ${seller.taxId}`);
  if (seller.foodLicence) head.push(`Food licence: ${seller.foodLicence}`);
  return head;
}

/** Who the bill is from and to: legal name, tax ID, food licence; the buyer's tax ID and place of supply. */
function parties(inv: RestaurantInvoice, store: Store) {
  const { order: o, seller } = inv;
  const head = sellerLines(seller, store);
  const meta: [string, string][] = [
    [o.invoiceNo ? "Invoice" : "Bill", o.invoiceNo || o.orderNo],
    ["Order", o.orderNo],
    ["Date", dateTime(o.closedAt ?? o.billedAt ?? o.createdAt, store.timezone)],
    [typeLabel[o.type], orderPlace(o) + (o.covers ? ` · ${o.covers} pax` : "")],
  ];
  if (o.waiterName) meta.push(["Served by", o.waiterName]);
  if (o.customer.name) meta.push(["Customer", o.customer.name]);
  if (o.customer.taxId) meta.push([`Customer ${seller.taxIdLabel || "tax ID"}`, o.customer.taxId]);
  if (o.customer.region && o.placeOfSupply) meta.push(["Place of supply", o.placeOfSupply]);
  return { head, meta };
}

/** Totals after the lines: discount, charges, tax by component (as stored on the order), round-off, total. */
function totals(o: RestaurantOrder, m: (v: number) => string) {
  const t: { label: string; value: string; bold?: boolean }[] = [{ label: "Subtotal", value: m(o.subtotal) }];
  if (o.discount) t.push({ label: `Discount ${pct(o.discountBps)}`, value: `-${m(o.discount)}` });
  for (const c of o.charges) t.push({ label: c.kind === "service" ? `Service charge ${pct(c.rateBps)}` : c.name, value: m(c.taxable) });
  for (const c of o.taxSummary) if (c.amount) t.push({ label: `${c.name} ${pct(c.rateBps)}`, value: m(c.amount) });
  if (o.roundOff) t.push({ label: "Round off", value: m(o.roundOff) });
  t.push({ label: "TOTAL", value: m(o.total), bold: true });
  return t;
}

/** The bill as a print document (ESC/POS) and as 80 mm HTML (the fallback). */
export function billDocs(inv: RestaurantInvoice, store: Store): { doc: PrintDoc; html: string } {
  const o = inv.order;
  const cur = inv.seller.currency;
  const m = (v: number) => money(v, cur);
  const { head, meta } = parties(inv, store);
  const lines = billLines(o);
  const tot = totals(o, m);
  const pays = o.payments.map((p) => ({ label: payLabel[p.method] ?? p.method, value: m(p.amount) }));
  if (o.change) pays.push({ label: "Change", value: m(o.change) });
  if (o.tips) pays.push({ label: "Tips (not in the bill)", value: m(o.tips) });
  const footer: string[] = [];
  if (o.status === "billed" && o.balance > 0) footer.push(`Amount due ${m(o.balance)}`);
  if (o.pointsEarned) footer.push(`You earned ${o.pointsEarned} points`);
  const e = inv.eInvoice && inv.eInvoice.status === "generated" ? inv.eInvoice : null;
  if (e?.irn) footer.push(`IRN ${e.irn}`, `Ack ${e.ackNo}`);
  footer.push("Thank you! Visit again.");
  const doc: PrintDoc = {
    title: [store.name],
    header: head,
    meta,
    lines: lines.map((l) => ({ name: l.name, amount: m(l.amount), detail: `${qty(l.quantity)} × ${m(l.unitPrice)}${l.detail ? ` · ${l.detail}` : ""}` })),
    totals: [...tot, ...pays],
    footer,
    qr: e?.signedQr || undefined,
  };
  const rows = lines
    .map(
      (l) => `<tr><td colspan="2">${esc(l.name)}${l.detail ? `<div class="muted">${esc(l.detail)}</div>` : ""}</td></tr>
<tr><td class="muted">${esc(qty(l.quantity))} × ${esc(m(l.unitPrice))}</td><td class="r">${esc(m(l.amount))}</td></tr>`,
    )
    .join("");
  const tr = (r: { label: string; value: string; bold?: boolean }) =>
    `<tr${r.bold ? ' class="big"' : ""}><td>${esc(r.label)}</td><td class="r">${esc(r.value)}</td></tr>`;
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(o.invoiceNo || o.orderNo)}</title><style>${CSS}</style></head><body>
<h1>${esc(store.name)}</h1>
${head.map((h) => `<div class="c muted">${esc(h)}</div>`).join("")}
<hr><table>${meta.map(([k, v]) => `<tr><td>${esc(k)}</td><td class="r">${esc(v)}</td></tr>`).join("")}</table>
<hr><table>${rows}</table><hr><table>${tot.map(tr).join("")}</table>
${pays.length ? `<hr><table>${pays.map(tr).join("")}</table>` : ""}
<hr>${footer.map((f) => `<div class="c muted">${esc(f)}</div>`).join("")}
</body></html>`;
  return { doc, html };
}

/** Prints an order's bill with the seller's details (fetched); cash opens the drawer. */
export async function printBill(o: RestaurantOrder, store: Store, opts?: { cash?: boolean }) {
  const inv = await api.restaurant.invoice(o.storeId, o.id);
  const { doc, html } = billDocs(inv, store);
  await printReceiptDoc(doc, html, opts);
}

/** A credit note (refund of a paid bill) as a print document and 80 mm HTML. */
export function creditNoteDocs(cn: RestaurantCreditNote, store: Store): { doc: PrintDoc; html: string } {
  const r = cn.refund;
  const m = (v: number) => money(v, cn.seller.currency);
  const head = sellerLines(cn.seller, store);
  const meta: [string, string][] = [
    ["Credit note", r.creditNoteNo],
    ["Against invoice", r.invoiceNo || r.orderNo],
    ["Date", dateTime(r.createdAt, store.timezone)],
  ];
  if (r.customer.name) meta.push(["Customer", r.customer.name]);
  if (r.customer.taxId) meta.push([`Customer ${cn.seller.taxIdLabel || "tax ID"}`, r.customer.taxId]);
  meta.push(["Reason", r.reason]);
  const lines = r.lines.map((l) => ({
    name: l.name,
    amount: m(l.amount),
    detail: l.quantity ? `${qty(l.quantity)} portion${l.quantity === 1 ? "" : "s"}` : l.chargeKind ? "charge" : "part of the bill",
  }));
  const tot: { label: string; value: string; bold?: boolean }[] = [{ label: "Taxable", value: m(r.taxable) }];
  for (const c of r.taxSummary) if (c.amount) tot.push({ label: `${c.name} ${pct(c.rateBps)}`, value: m(c.amount) });
  if (r.roundOff) tot.push({ label: "Round off", value: m(r.roundOff) });
  tot.push({ label: "REFUND", value: m(r.amount), bold: true });
  tot.push({ label: `Paid back: ${payLabel[r.method] ?? r.method}`, value: m(r.amount) });
  const footer: string[] = [];
  if (r.voucherCode) footer.push(`Voucher ${r.voucherCode}`);
  const e = cn.eInvoice && cn.eInvoice.status === "generated" ? cn.eInvoice : null;
  if (e?.irn) footer.push(`IRN ${e.irn}`, `Ack ${e.ackNo}`);
  if (r.approverName) footer.push(`Approved by ${r.approverName}`);
  const doc: PrintDoc = { title: [store.name, "CREDIT NOTE"], header: head, meta, lines, totals: tot, footer, qr: e?.signedQr || undefined };
  const tr = (x: { label: string; value: string; bold?: boolean }) =>
    `<tr${x.bold ? ' class="big"' : ""}><td>${esc(x.label)}</td><td class="r">${esc(x.value)}</td></tr>`;
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(r.creditNoteNo)}</title><style>${CSS}</style></head><body>
<h1>${esc(store.name)}</h1><h2>CREDIT NOTE</h2>
${head.map((h) => `<div class="c muted">${esc(h)}</div>`).join("")}
<hr><table>${meta.map(([k, v]) => `<tr><td>${esc(k)}</td><td class="r">${esc(v)}</td></tr>`).join("")}</table>
<hr><table>${lines.map((l) => `<tr><td>${esc(l.name)}<div class="muted">${esc(l.detail)}</div></td><td class="r">${esc(l.amount)}</td></tr>`).join("")}</table>
<hr><table>${tot.map(tr).join("")}</table>
${footer.length ? `<hr>${footer.map((f) => `<div class="c muted">${esc(f)}</div>`).join("")}` : ""}
</body></html>`;
  return { doc, html };
}

/** Prints a credit note (fetched with the seller's details). */
export async function printCreditNote(sid: string, refundId: string, store: Store) {
  const cn = await api.restaurant.creditNote(sid, refundId);
  const { doc, html } = creditNoteDocs(cn, store);
  await printReceiptDoc(doc, html);
}

/** One kitchen ticket (one station), big type, options and notes under each dish. */
export function kotDocs(o: RestaurantOrder, kot: { id: string; number: number; station: string }, timeZone?: string) {
  const lines = o.lines.filter((l) => l.kotId === kot.id);
  const course = lines.find((l) => l.course > 0)?.course ?? 0;
  const sub = `${o.orderNo} · ${typeLabel[o.type]}${o.covers ? ` · ${o.covers} pax` : ""}${course ? ` · Course ${course}` : ""}`;
  const when = `${dateTime(new Date().toISOString(), timeZone)}${o.waiterName ? ` · ${o.waiterName}` : ""}`;
  const extra = (l: OrderLine) => [lineDetail(l), l.seat ? `Seat ${l.seat}` : "", l.note ? `» ${l.note}` : ""].filter(Boolean).join(" · ");
  const doc: PrintDoc = {
    title: [`KOT #${kot.number} ${kot.station.toUpperCase()}`, orderPlace(o)],
    header: [sub, when],
    lines: lines.map((l) => ({ name: `${qty(l.quantity)} x ${l.name}${l.voided ? " (VOID)" : ""}`, detail: extra(l) || undefined, big: true })),
    footer: o.note ? [`Note: ${o.note}`] : [],
  };
  const rows = lines
    .map(
      (l) => `<tr class="${l.voided ? "void" : ""}"><td class="q">${esc(qty(l.quantity))}</td><td class="item">${esc(l.name)}</td></tr>
${extra(l) ? `<tr><td></td><td class="note">${esc(extra(l))}</td></tr>` : ""}`,
    )
    .join("");
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>KOT ${kot.number}</title><style>${CSS}</style></head><body>
<h1>KOT #${kot.number} · ${esc(kot.station.toUpperCase())}</h1>
<h2>${esc(orderPlace(o))}</h2>
<div class="c">${esc(sub)}</div>
<div class="c muted">${esc(when)}</div>
<hr><table>${rows}</table><hr>
${o.note ? `<div>Note: ${esc(o.note)}</div>` : ""}
</body></html>`;
  return { doc, html };
}

/** Prints the given tickets of an order, each on its station's printer. */
export async function printKOTs(o: RestaurantOrder, kots: { id: string; number: number; station: string }[], timeZone?: string) {
  for (const k of kots) {
    const { doc, html } = kotDocs(o, k, timeZone);
    await printKitchenDoc(k.station, doc, html);
  }
}
