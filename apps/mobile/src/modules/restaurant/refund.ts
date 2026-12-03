// Refunds by item, without React: which bill lines can still be refunded and what the entered quantities ask for.
import type { RestaurantOrder } from "@pos/api-client";

type Line = Pick<RestaurantOrder["lines"][number], "id" | "voided" | "quantity" | "refundedQuantity">;

/** Lines that still have portions to refund (not voided, not all refunded yet). */
export function refundableLines<L extends Line>(lines: L[]): L[] {
  return lines.filter((l) => !l.voided && l.quantity > l.refundedQuantity);
}

/** What is left to refund of a line, rounded to thousandths. */
export const refundLeft = (l: Line): number => Math.round((l.quantity - l.refundedQuantity) * 1000) / 1000;

/**
 * The lines and quantities to send, from what was typed per line ("" or "0" = none). `error` is set when a quantity
 * isn't a number from 0 up to what is left of its line.
 */
export function chosenRefundLines(lines: Line[], typed: Record<string, string>): { lines: { lineId: string; quantity: number }[]; error: string | null } {
  const out: { lineId: string; quantity: number }[] = [];
  for (const l of refundableLines(lines)) {
    const t = (typed[l.id] ?? "").replace(",", ".").trim();
    if (!t) continue;
    const q = Number(t);
    if (!Number.isFinite(q) || q < 0 || q > refundLeft(l) + 1e-9) return { lines: [], error: `Refund from 0 to ${refundLeft(l)} of each item.` };
    if (q > 0) out.push({ lineId: l.id, quantity: Math.round(q * 1000) / 1000 });
  }
  return { lines: out, error: null };
}
