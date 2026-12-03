import type { CardTerminal, PaymentSettings } from "./types";

/** The card terminals a store's tills can use (all of the business's when no store is given). */
export function cardTerminalsFor(p: PaymentSettings | undefined, storeId?: string): CardTerminal[] {
  return (p?.terminals ?? []).filter((t) => !storeId || !t.storeId || t.storeId === storeId);
}

/** Whether to offer "Show UPI QR": the business has a UPI ID or a UPI provider that confirms payments. */
export const hasUpiQr = (p: PaymentSettings | undefined) => !!(p?.upiVpa || p?.upiProvider);

/** Whether to offer "Send to card terminal". */
export const hasCardTerminal = (p: PaymentSettings | undefined, storeId?: string) => cardTerminalsFor(p, storeId).length > 0;
