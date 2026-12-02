import { useCallback, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import { api } from "./api";
import { useSession } from "./session";
import { useOutbox } from "./modules/retail/outbox";
import { colors, space } from "./theme";

// The shift chip's answer is shared by every screen's header for a minute.
let shiftCache: { storeId: string; open: boolean; at: number } | null = null;

/** Whether the caller has a shift open at the store (null while unknown). */
function useShiftOpen(storeId: string | undefined, offline: boolean): boolean | null {
  const [open, setOpen] = useState<boolean | null>(shiftCache && shiftCache.storeId === storeId ? shiftCache.open : null);
  useFocusEffect(
    useCallback(() => {
      if (!storeId || offline) return;
      if (shiftCache && shiftCache.storeId === storeId && Date.now() - shiftCache.at < 60_000) {
        setOpen(shiftCache.open);
        return;
      }
      api.currentShift(storeId).then(
        (sh) => {
          shiftCache = { storeId, open: !!sh, at: Date.now() };
          setOpen(!!sh);
        },
        () => setOpen(null),
      );
    }, [storeId, offline]),
  );
  return open;
}

/** Store switcher, shift chip and "pending sync" badge, shown on every main screen. */
export function HeaderRight() {
  const { store, offline } = useSession();
  const pending = useOutbox().length;
  const shiftOpen = useShiftOpen(store?.id, offline);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, marginRight: space.md }}>
      {pending > 0 ? (
        <Pressable
          onPress={() => router.navigate("/sales")}
          style={{ backgroundColor: colors.warningBg, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 12 }}
        >
          <Text style={{ color: colors.warning, fontWeight: "700", fontSize: 12 }}>{pending} pending sync</Text>
        </Pressable>
      ) : offline ? (
        <Text style={{ color: colors.warning, fontWeight: "700", fontSize: 12 }}>Offline</Text>
      ) : null}
      {shiftOpen !== null ? (
        <Pressable
          onPress={() => router.push("/core/shift")}
          hitSlop={6}
          style={{ backgroundColor: shiftOpen ? colors.successBg : store?.requireShift ? "#FEE2E2" : colors.chip, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 12 }}
        >
          <Text style={{ color: shiftOpen ? colors.success : store?.requireShift ? colors.danger : colors.muted, fontWeight: "700", fontSize: 12 }}>
            {shiftOpen ? "Shift open" : "No shift"}
          </Text>
        </Pressable>
      ) : null}
      <Pressable onPress={() => router.push("/stores")} hitSlop={8}>
        <Text style={{ color: colors.primary, fontWeight: "600", fontSize: 15 }} numberOfLines={1}>
          {store?.code || store?.name || "Store"} ▾
        </Text>
      </Pressable>
    </View>
  );
}
