import type { GrowthSettings, LoyaltySettings } from "@pos/api-client";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api";

// The core's growth settings as the till uses them: loyalty points, UPI QR / card terminal, automatic bills.
// Offline (or before they load) the till just doesn't offer those options.

export function useGrowth(bid: string | undefined): GrowthSettings | null {
  const q = useQuery({
    queryKey: ["growth", bid],
    queryFn: () => api.growthSettings(bid!),
    enabled: !!bid,
    staleTime: 5 * 60_000,
    retry: false,
  });
  return q.data ?? null;
}

/** A customer's points balance (only fetched when loyalty is on). */
export function useCustomerPoints(bid: string | undefined, customerId: string | null | undefined, loyaltyOn: boolean) {
  const q = useQuery({
    queryKey: ["customer-points", bid, customerId],
    queryFn: () => api.customerPoints(bid!, customerId!, { limit: 1 }),
    enabled: !!bid && !!customerId && loyaltyOn,
    retry: false,
  });
  return q.data?.points ?? null;
}

/** The most that can be paid with points: whole points, no more than due, at least minRedeem points (else 0). */
export function maxPointsPay(points: number, due: number, l: LoyaltySettings): number {
  if (!l.enabled || l.pointValue <= 0) return 0;
  const n = Math.min(points, Math.floor(due / l.pointValue));
  return n >= Math.max(1, l.minRedeem) ? n * l.pointValue : 0;
}
