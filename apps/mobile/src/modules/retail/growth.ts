// The core's growth settings at the till (loyalty points, dynamic UPI QR, card terminal), cached for offline tills,
// and the points arithmetic of the pay sheet.
import { useEffect, useState } from "react";
import type { GrowthSettings, LoyaltySettings } from "@pos/api-client";
import { api } from "../../api";
import { isTransient } from "../../errors";
import { getJSON, setJSON } from "../../storage";

const growthKey = (bid: string) => `pos.retail.growth.${bid}`;

export function useGrowthSettings(bid: string): GrowthSettings | null {
  const [st, setSt] = useState<GrowthSettings | null>(null);
  useEffect(() => {
    let live = true;
    getJSON<GrowthSettings>(growthKey(bid)).then((c) => live && c && setSt((x) => x ?? c));
    api.growthSettings(bid).then(
      (g) => {
        if (!live) return;
        setSt(g);
        setJSON(growthKey(bid), g);
      },
      (e) => {
        if (!isTransient(e)) console.warn("growth settings", e);
      },
    );
    return () => {
      live = false;
    };
  }, [bid]);
  return st;
}

/** Loyalty that can pay: on, with a point value. */
export const loyaltyOn = (g: GrowthSettings | null): LoyaltySettings | null =>
  g?.loyalty.enabled && g.loyalty.pointValue > 0 ? g.loyalty : null;

/** The most a customer's points can pay of `due`: whole points only, nothing when below the minimum. */
export function maxPointsAmount(l: LoyaltySettings, balance: number, due: number): number {
  const pts = Math.min(balance, Math.floor(due / l.pointValue));
  return pts >= Math.max(1, l.minRedeem) ? pts * l.pointValue : 0;
}

/** Why `amount` can't be paid with points, or "". */
export function pointsProblem(l: LoyaltySettings, balance: number, amount: number, money: (n: number) => string): string {
  if (amount % l.pointValue) return `Whole points only: a multiple of ${money(l.pointValue)}.`;
  const pts = amount / l.pointValue;
  if (pts < l.minRedeem) return `At least ${l.minRedeem} points at a time.`;
  if (pts > balance) return `Only ${balance} points left.`;
  return "";
}
