import { Pressable, Text, View } from "react-native";
import { router } from "expo-router";
import { useSession } from "./session";
import { useOutbox } from "./modules/retail/outbox";
import { colors, space } from "./theme";

/** Store switcher + "pending sync" badge, shown on every main screen. */
export function HeaderRight() {
  const { store, offline } = useSession();
  const pending = useOutbox().length;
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
      <Pressable onPress={() => router.push("/stores")} hitSlop={8}>
        <Text style={{ color: colors.primary, fontWeight: "600", fontSize: 15 }} numberOfLines={1}>
          {store?.code || store?.name || "Store"} ▾
        </Text>
      </Pressable>
    </View>
  );
}
