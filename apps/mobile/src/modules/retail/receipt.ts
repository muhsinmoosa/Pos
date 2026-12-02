// Receipt rendering (plain text for Share, HTML for expo-print → PDF).
import { Share } from "react-native";
import * as Print from "expo-print";
import * as Sharing from "expo-sharing";
import type { PaymentMethod, Sale, Store, Business } from "@pos/api-client";
import { formatDateTime, formatMoney, formatQty } from "../../format";

/** What a receipt needs; built from a server Sale or from a sale queued offline. */
export interface ReceiptData {
  receiptNo: string;
  pending: boolean;
  occurredAt: string;
  cashierName?: string;
  lines: { name: string; quantity: number; unit: Sale["lines"][number]["unit"]; unitPrice: number; discount: number; total: number }[];
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  payments: { method: PaymentMethod; amount: number }[];
  paid: number;
  change: number;
  refunded?: number;
}

export function receiptFromSale(sale: Sale): ReceiptData {
  return {
    receiptNo: sale.receiptNo,
    pending: false,
    occurredAt: sale.occurredAt,
    cashierName: sale.cashierName,
    lines: sale.lines.map((l) => ({
      name: l.name,
      quantity: l.quantity,
      unit: l.unit,
      unitPrice: l.unitPrice,
      discount: l.discount,
      total: l.total,
    })),
    subtotal: sale.subtotal,
    discount: sale.discount,
    tax: sale.tax,
    total: sale.total,
    payments: sale.payments,
    paid: sale.paid,
    change: sale.change,
    refunded: sale.refunded,
  };
}

const methodLabel: Record<PaymentMethod, string> = { cash: "Cash", card: "Card", upi: "UPI", other: "Other", account: "On account", points: "Points", voucher: "Voucher" };
export const paymentLabel = (m: PaymentMethod) => methodLabel[m];

export function receiptText(r: ReceiptData, store: Store, business: Business | null): string {
  const cur = business?.currency ?? "INR";
  const m = (n: number) => formatMoney(n, cur);
  const out: string[] = [];
  out.push(business?.name ?? store.name, store.name, store.address, store.phone ? `Tel ${store.phone}` : "");
  out.push("", `Receipt ${r.receiptNo}${r.pending ? " (pending sync)" : ""}`, formatDateTime(r.occurredAt));
  if (r.cashierName) out.push(`Cashier: ${r.cashierName}`);
  out.push("--------------------------------");
  for (const l of r.lines) {
    out.push(l.name, `  ${formatQty(l.quantity, l.unit)} x ${m(l.unitPrice)}${l.discount ? ` -${m(l.discount)}` : ""}  ${m(l.total)}`);
  }
  out.push("--------------------------------");
  out.push(`Subtotal  ${m(r.subtotal)}`);
  if (r.discount) out.push(`Discount  -${m(r.discount)}`);
  out.push(`Tax${business?.pricesIncludeTax ? " (incl.)" : ""}  ${m(r.tax)}`, `TOTAL  ${m(r.total)}`);
  for (const p of r.payments) out.push(`${paymentLabel(p.method)}  ${m(p.amount)}`);
  if (r.change) out.push(`Change  ${m(r.change)}`);
  if (r.refunded) out.push(`Refunded  ${m(r.refunded)}`);
  if (business?.receiptFooter) out.push("", business.receiptFooter);
  return out.filter((x, i, a) => !(x === "" && a[i - 1] === "")).join("\n");
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export function receiptHtml(r: ReceiptData, store: Store, business: Business | null): string {
  const cur = business?.currency ?? "INR";
  const m = (n: number) => esc(formatMoney(n, cur));
  const rows = r.lines
    .map(
      (l) =>
        `<tr><td>${esc(l.name)}<br><small>${esc(formatQty(l.quantity, l.unit))} × ${m(l.unitPrice)}${
          l.discount ? ` − ${m(l.discount)}` : ""
        }</small></td><td class="r">${m(l.total)}</td></tr>`,
    )
    .join("");
  const kv = (k: string, v: string, b = false) => `<tr${b ? ' class="b"' : ""}><td>${k}</td><td class="r">${v}</td></tr>`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    body{font-family:-apple-system,Roboto,sans-serif;width:72mm;margin:0 auto;font-size:12px;color:#111}
    h1{font-size:16px;text-align:center;margin:8px 0 2px} p{text-align:center;margin:2px 0}
    table{width:100%;border-collapse:collapse} td{padding:3px 0;vertical-align:top} .r{text-align:right;white-space:nowrap}
    .b td{font-weight:bold;font-size:14px} hr{border:0;border-top:1px dashed #999}
  </style></head><body>
    <h1>${esc(business?.name ?? store.name)}</h1>
    <p>${esc(store.name)}</p>${store.address ? `<p>${esc(store.address)}</p>` : ""}${store.phone ? `<p>Tel ${esc(store.phone)}</p>` : ""}
    <hr><p>Receipt ${esc(r.receiptNo)}${r.pending ? " (pending sync)" : ""}</p><p>${esc(formatDateTime(r.occurredAt))}</p>
    ${r.cashierName ? `<p>Cashier: ${esc(r.cashierName)}</p>` : ""}<hr>
    <table>${rows}</table><hr>
    <table>${kv("Subtotal", m(r.subtotal))}${r.discount ? kv("Discount", "−" + m(r.discount)) : ""}${kv(
      business?.pricesIncludeTax ? "Tax (included)" : "Tax",
      m(r.tax),
    )}${kv("Total", m(r.total), true)}
    ${r.payments.map((p) => kv(paymentLabel(p.method), m(p.amount))).join("")}${r.change ? kv("Change", m(r.change)) : ""}
    ${r.refunded ? kv("Refunded", m(r.refunded)) : ""}</table>
    ${business?.receiptFooter ? `<hr><p>${esc(business.receiptFooter)}</p>` : ""}
  </body></html>`;
}

export async function shareReceiptPdf(r: ReceiptData, store: Store, business: Business | null) {
  const { uri } = await Print.printToFileAsync({ html: receiptHtml(r, store, business), width: 288 });
  if (await Sharing.isAvailableAsync()) {
    await Sharing.shareAsync(uri, { mimeType: "application/pdf", dialogTitle: `Receipt ${r.receiptNo}`, UTI: "com.adobe.pdf" });
  } else {
    await shareReceiptText(r, store, business);
  }
}

export async function shareReceiptText(r: ReceiptData, store: Store, business: Business | null) {
  await Share.share({ message: receiptText(r, store, business), title: `Receipt ${r.receiptNo}` });
}

export async function printReceipt(r: ReceiptData, store: Store, business: Business | null) {
  await Print.printAsync({ html: receiptHtml(r, store, business) });
}

/** The receipt shown right after checkout (in-memory hand-off to the receipt screen). */
let current: ReceiptData | null = null;
export const setCurrentReceipt = (r: ReceiptData) => {
  current = r;
};
export const getCurrentReceipt = () => current;
