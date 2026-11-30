// Money helpers. Amounts are integers in minor units; the server computes the real totals.

const fractionDigits = (currency: string) => {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
};

/** 12345 INR → "₹123.45" */
export function formatMoney(minor: number, currency = "INR", locale?: string): string {
  const d = fractionDigits(currency);
  return new Intl.NumberFormat(locale, { style: "currency", currency }).format(minor / 10 ** d);
}

/** "123.45" → 12345 (for price inputs). Returns NaN for bad input. */
export function parseMoney(text: string, currency = "INR"): number {
  const d = fractionDigits(currency);
  const n = Number(text.replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 10 ** d) : NaN;
}

/** Minor units → plain decimal string for an input field. */
export function toMoneyInput(minor: number, currency = "INR"): string {
  const d = fractionDigits(currency);
  return (minor / 10 ** d).toFixed(d);
}

/** Round half away from zero, like the server (Math.round rounds -2.5 to -2). */
export function roundHalfAway(n: number): number {
  return Math.sign(n) * Math.round(Math.abs(n));
}

/**
 * Estimate of a cart line, matching the server's rounding (half away from zero).
 * Server is authoritative; use this only for the on-screen total before the sale is sent.
 */

export function estimateLine(
  unitPrice: number,
  quantity: number,
  discount: number,
  taxRateBps: number,
  pricesIncludeTax: boolean,
): { gross: number; tax: number; total: number } {
  const gross = roundHalfAway(unitPrice * quantity);
  const net = gross - discount;
  if (pricesIncludeTax) {
    const tax = roundHalfAway((net * taxRateBps) / (10000 + taxRateBps));
    return { gross, tax, total: net };
  }
  const tax = roundHalfAway((net * taxRateBps) / 10000);
  return { gross, tax, total: net + tax };
}
