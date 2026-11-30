import type { ChannelConnection } from "@pos/api-client";
import { ApiError } from "@pos/api-client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { api } from "./api";

/**
 * The current store's online ordering connections. null when the server has the online orders module off
 * (the routes answer 404), so the app hides everything about it.
 */
export function useChannels(storeId: string | undefined) {
  return useQuery({
    queryKey: ["channels", storeId],
    enabled: !!storeId,
    staleTime: 60_000,
    retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 2,
    queryFn: async (): Promise<ChannelConnection[] | null> => {
      try {
        return await api.channels(storeId!);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404 && e.body.error === "not_found") return null;
        throw e;
      }
    },
  });
}

/** True when the store takes online orders (an enabled connection). */
export function useOnlineOrdersOn(storeId: string | undefined): boolean {
  const ch = useChannels(storeId);
  return !!ch.data?.some((c) => c.enabled);
}

/** Orders waiting to be accepted, polled every 10 s while the store takes online orders. Beeps when one arrives. */
export function useNewOnlineOrders(storeId: string | undefined, on: boolean): number {
  const q = useQuery({
    queryKey: ["onlineOrders", storeId, "placed-count"],
    enabled: !!storeId && on,
    refetchInterval: 10_000,
    refetchIntervalInBackground: true,
    queryFn: () => api.onlineOrders(storeId!, { status: "placed", limit: 1 }),
  });
  const count = q.data?.total ?? 0;
  const last = useRef<number | null>(null);
  useEffect(() => {
    if (last.current !== null && count > last.current) beep();
    last.current = count;
  }, [count]);
  return count;
}

function beep() {
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.15, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.6);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.6);
    osc.onended = () => void ctx.close();
  } catch {
    // No audio (e.g. autoplay blocked): the badge still shows the count.
  }
}
