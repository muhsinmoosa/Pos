// Sharing and printing receipts, tax invoices and credit notes (the documents themselves are built in ./invoice).
import { Share } from "react-native";
import * as Print from "expo-print";
import * as Sharing from "expo-sharing";
import { qrSvg, type Business, type Refund, type Sale, type Store } from "@pos/api-client";
import { formatDateTime, formatMoney, formatQty } from "../../format";
import { docFromRefund, docFromSale, docTitle, invoiceHtml, invoiceText, sellerFrom, type InvoiceDoc, type InvoiceFormat } from "./invoice";

export { paymentLabel, paymentText, type InvoiceDoc } from "./invoice";

export function invoiceFormat(currency: string): InvoiceFormat {
  return { money: (n) => formatMoney(n, currency), qty: formatQty, dateTime: formatDateTime, qrSvg: (t) => qrSvg(t) };
}

const fallback = (store: Store, business: Business | null) => sellerFrom(business, store);

export function receiptFromSale(sale: Sale, store: Store, business: Business | null): InvoiceDoc {
  return { ...docFromSale(sale, fallback(store, business), business?.receiptFooter ?? ""), storePhone: store.phone };
}

export function creditNoteFromRefund(sale: Sale, refund: Refund, store: Store, business: Business | null): InvoiceDoc {
  return { ...docFromRefund(sale, refund, fallback(store, business), business?.receiptFooter ?? ""), storePhone: store.phone };
}

const currencyOf = (d: InvoiceDoc, business: Business | null) => d.seller.currency || business?.currency || "INR";

export async function shareReceiptPdf(d: InvoiceDoc, business: Business | null) {
  const { uri } = await Print.printToFileAsync({ html: invoiceHtml(d, invoiceFormat(currencyOf(d, business))), width: 288 });
  if (await Sharing.isAvailableAsync()) {
    await Sharing.shareAsync(uri, { mimeType: "application/pdf", dialogTitle: `${docTitle(d)} ${d.number}`, UTI: "com.adobe.pdf" });
  } else {
    await shareReceiptText(d, business);
  }
}

export async function shareReceiptText(d: InvoiceDoc, business: Business | null) {
  await Share.share({ message: invoiceText(d, invoiceFormat(currencyOf(d, business))), title: `${docTitle(d)} ${d.number}` });
}

export async function printReceipt(d: InvoiceDoc, business: Business | null) {
  await Print.printAsync({ html: invoiceHtml(d, invoiceFormat(currencyOf(d, business))) });
}

/** The receipt shown right after checkout (in-memory hand-off to the receipt screen). */
let current: InvoiceDoc | null = null;
export const setCurrentReceipt = (r: InvoiceDoc) => {
  current = r;
};
export const getCurrentReceipt = () => current;
