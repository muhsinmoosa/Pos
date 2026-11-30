import type { Business, Reservation, Store } from "@pos/api-client";
import { money } from "../../lib/format";
import { escapeHtml as esc, methodLabel, printHtml } from "../../lib/receipt";

/** Guest folio / invoice as self-contained HTML for the receipt printer (same path as sales receipts). */
export function folioHtml(r: Reservation, store: Store, business: Business | null): string {
  const cur = business?.currency ?? "INR";
  const m = (v: number) => esc(money(v, cur));
  const f = r.folio;
  const settled = r.status === "checked_out";
  const rows = (f?.entries ?? [])
    .map((e) => {
      const sign = e.kind === "payment" ? "−" : "";
      const what =
        e.kind === "payment" || e.kind === "refund"
          ? `${e.kind === "payment" ? "Payment" : "Refund"}${e.method ? ` (${methodLabel[e.method]})` : ""}${e.reference ? ` ${e.reference}` : ""}`
          : e.description || (e.kind === "room" ? `Room ${e.night ?? ""}` : "Charge");
      return `<tr><td>${esc(e.night ?? e.createdAt.slice(0, 10))}</td><td>${esc(what)}</td><td class="r">${sign}${m(e.amount)}</td></tr>`;
    })
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(r.confirmationNo)}</title><style>
@page{size:80mm auto;margin:0}
body{width:72mm;margin:0 auto;padding:4mm 0;font:12px/1.35 "Courier New",monospace;color:#000}
h1{font-size:15px;text-align:center;margin:0}.c{text-align:center}.r{text-align:right;white-space:nowrap}
table{width:100%;border-collapse:collapse}td{padding:1px 2px;vertical-align:top}
hr{border:0;border-top:1px dashed #000;margin:6px 0}.big td{font-size:14px;font-weight:bold}.muted{font-size:11px}
</style></head><body>
<h1>${esc(store.name)}</h1>
${business?.name && business.name !== store.name ? `<div class="c">${esc(business.name)}</div>` : ""}
${store.address ? `<div class="c muted">${esc(store.address)}</div>` : ""}
${store.phone ? `<div class="c muted">Tel ${esc(store.phone)}</div>` : ""}
<hr><div class="c"><strong>${settled ? "INVOICE" : "GUEST FOLIO"}</strong></div>
<table><tr><td>Booking</td><td class="r">${esc(r.confirmationNo)}</td></tr>
<tr><td>Guest</td><td class="r">${esc(r.guest.name)}</td></tr>
<tr><td>Room</td><td class="r">${esc(r.room?.number ?? "—")} ${esc(r.roomType.name)}</td></tr>
<tr><td>Stay</td><td class="r">${esc(r.arrival)} → ${esc(r.departure)} (${r.nights})</td></tr>
<tr><td>Guests</td><td class="r">${r.adults}${r.children ? ` + ${r.children}` : ""}</td></tr></table>
<hr><table>${rows}</table><hr><table>
<tr><td>Charges</td><td class="r">${m(f?.charges ?? 0)}</td></tr>
<tr><td>Tax${business?.pricesIncludeTax ? " (incl.)" : ""}</td><td class="r">${m(f?.tax ?? 0)}</td></tr>
<tr><td>Payments</td><td class="r">−${m(f?.payments ?? 0)}</td></tr>
${f?.refunds ? `<tr><td>Refunds</td><td class="r">${m(f.refunds)}</td></tr>` : ""}
<tr class="big"><td>BALANCE</td><td class="r">${m(f?.balance ?? r.balance)}</td></tr>
${!settled && f && f.dueAtCheckout !== f.balance ? `<tr><td>Due at check-out</td><td class="r">${m(f.dueAtCheckout)}</td></tr>` : ""}
</table>
${business?.receiptFooter ? `<hr><div class="c">${esc(business.receiptFooter).replace(/\n/g, "<br>")}</div>` : ""}
<div class="c muted" style="margin-top:6px">Thank you for staying with us!</div>
</body></html>`;
}

export const printFolio = (r: Reservation, store: Store, business: Business | null) =>
  printHtml(folioHtml(r, store, business), { silent: false });
