import { roundHalfAway, type Business, type RestaurantOrder, type Store } from "@pos/api-client";
import { dateTime, money, pct, qty } from "../../lib/format";
import { escapeHtml as esc, printHtml } from "../../lib/receipt";
import { orderPlace, payLabel, typeLabel } from "./common";

export interface TaxRow {
  rateBps: number;
  taxable: number;
  tax: number;
}

/**
 * GST by rate for a bill: the server's per-line maths (discount % off each line, then tax out of / on top of the
 * discounted amount). The order's own subtotal/discount/tax/total stay the authoritative totals.
 */
export function taxBreakdown(o: RestaurantOrder, pricesIncludeTax: boolean): TaxRow[] {
  const by = new Map<number, TaxRow>();
  for (const l of o.lines) {
    if (l.voided) continue;
    const d = roundHalfAway((l.amount * o.discountBps) / 10000);
    const net = l.amount - d;
    const tax = pricesIncludeTax
      ? roundHalfAway((net * l.taxRateBps) / (10000 + l.taxRateBps))
      : roundHalfAway((net * l.taxRateBps) / 10000);
    const taxable = pricesIncludeTax ? net - tax : net;
    const row = by.get(l.taxRateBps) ?? { rateBps: l.taxRateBps, taxable: 0, tax: 0 };
    row.taxable += taxable;
    row.tax += tax;
    by.set(l.taxRateBps, row);
  }
  return [...by.values()].sort((a, b) => a.rateBps - b.rateBps);
}

/** Bill lines: live lines merged by dish, price and note (a dish sent in two KOTs prints once). */
export function billLines(o: RestaurantOrder) {
  const out: { name: string; quantity: number; unitPrice: number; amount: number; note: string }[] = [];
  for (const l of o.lines) {
    if (l.voided) continue;
    const same = out.find((x) => x.name === l.name && x.unitPrice === l.unitPrice);
    if (same) {
      same.quantity += l.quantity;
      same.amount += l.amount;
    } else out.push({ name: l.name, quantity: l.quantity, unitPrice: l.unitPrice, amount: l.amount, note: "" });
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

/** 80 mm customer bill: lines, discount, GST by rate, total, payments. */
export function billHtml(o: RestaurantOrder, store: Store, business: Business | null): string {
  const cur = business?.currency ?? "INR";
  const incl = business?.pricesIncludeTax ?? false;
  const m = (v: number) => esc(money(v, cur));
  const rows = billLines(o)
    .map(
      (l) => `<tr><td colspan="2">${esc(l.name)}</td></tr>
<tr><td class="muted">${esc(qty(l.quantity))} × ${m(l.unitPrice)}</td><td class="r">${m(l.amount)}</td></tr>`,
    )
    .join("");
  const gst = taxBreakdown(o, incl)
    .filter((t) => t.rateBps > 0)
    .map(
      (t) => `<tr class="muted"><td>GST ${esc(pct(t.rateBps))} on ${m(t.taxable)}</td><td class="r">${m(t.tax)}</td></tr>
<tr class="muted"><td>&nbsp; CGST ${esc(pct(t.rateBps / 2))} + SGST ${esc(pct(t.rateBps / 2))}</td><td class="r">${m(Math.floor(t.tax / 2))} + ${m(t.tax - Math.floor(t.tax / 2))}</td></tr>`,
    )
    .join("");
  const pays = o.payments.map((p) => `<tr><td>${esc(payLabel[p.method] ?? p.method)}</td><td class="r">${m(p.amount)}</td></tr>`).join("");
  const when = o.closedAt ?? o.billedAt ?? o.createdAt;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(o.orderNo)}</title><style>${CSS}</style></head><body>
<h1>${esc(store.name)}</h1>
${business?.name && business.name !== store.name ? `<div class="c">${esc(business.name)}</div>` : ""}
${store.address ? `<div class="c muted">${esc(store.address)}</div>` : ""}
${store.phone ? `<div class="c muted">Tel ${esc(store.phone)}</div>` : ""}
<hr><table><tr><td>Bill</td><td class="r">${esc(o.orderNo)}</td></tr>
<tr><td>Date</td><td class="r">${esc(dateTime(when, store.timezone))}</td></tr>
<tr><td>${esc(typeLabel[o.type])}</td><td class="r">${esc(orderPlace(o))}${o.covers ? ` · ${o.covers} pax` : ""}</td></tr>
${o.waiterName ? `<tr><td>Served by</td><td class="r">${esc(o.waiterName)}</td></tr>` : ""}</table>
<hr><table>${rows}</table><hr><table>
<tr><td>Subtotal</td><td class="r">${m(o.subtotal)}</td></tr>
${o.discount ? `<tr><td>Discount ${esc(pct(o.discountBps))}</td><td class="r">−${m(o.discount)}</td></tr>` : ""}
${gst}
<tr><td>Tax${incl ? " (incl.)" : ""}</td><td class="r">${m(o.tax)}</td></tr>
<tr class="big"><td>TOTAL</td><td class="r">${m(o.total)}</td></tr></table>
${pays ? `<hr><table>${pays}${o.change ? `<tr><td>Change</td><td class="r">${m(o.change)}</td></tr>` : ""}</table>` : ""}
${o.status === "billed" && o.balance > 0 ? `<hr><div class="c">Amount due ${m(o.balance)}</div>` : ""}
${business?.receiptFooter ? `<hr><div class="c">${esc(business.receiptFooter).replace(/\n/g, "<br>")}</div>` : ""}
<div class="c muted" style="margin-top:6px">Thank you! Visit again.</div>
</body></html>`;
}

export const printBill = (o: RestaurantOrder, store: Store, business: Business | null) =>
  printHtml(billHtml(o, store, business), { silent: false });

/** One kitchen ticket (one station), big type, notes under each dish. */
export function kotHtml(o: RestaurantOrder, kot: { id: string; number: number; station: string }, timeZone?: string): string {
  const lines = o.lines.filter((l) => l.kotId === kot.id);
  const rows = lines
    .map(
      (l) => `<tr class="${l.voided ? "void" : ""}"><td class="q">${esc(qty(l.quantity))}</td><td class="item">${esc(l.name)}</td></tr>
${l.note ? `<tr><td></td><td class="note">» ${esc(l.note)}</td></tr>` : ""}`,
    )
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>KOT ${kot.number}</title><style>${CSS}</style></head><body>
<h1>KOT #${kot.number} · ${esc(kot.station.toUpperCase())}</h1>
<h2>${esc(orderPlace(o))}</h2>
<div class="c">${esc(o.orderNo)} · ${esc(typeLabel[o.type])}${o.covers ? ` · ${o.covers} pax` : ""}</div>
<div class="c muted">${esc(dateTime(new Date().toISOString(), timeZone))}${o.waiterName ? ` · ${esc(o.waiterName)}` : ""}</div>
<hr><table>${rows}</table><hr>
${o.note ? `<div>Note: ${esc(o.note)}</div>` : ""}
</body></html>`;
}

/** Prints the given tickets of an order, one slip per station ticket. */
export async function printKOTs(o: RestaurantOrder, kots: { id: string; number: number; station: string }[], timeZone?: string) {
  for (const k of kots) await printHtml(kotHtml(o, k, timeZone));
}
