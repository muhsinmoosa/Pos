import { Text, View } from "react-native";
import { router } from "expo-router";
import type { Business } from "@pos/api-client";
import { Badge, Button, s } from "./ui";
import { colors, radius, space } from "./theme";

/** Usage vs plan limits. Renders nothing on Pro (unlimited). */
export function UsageBadge({ business, what }: { business: Business | null; what: "products" | "stores" }) {
  if (!business) return null;
  const max = what === "products" ? business.limits.maxActiveProducts : business.limits.maxStores;
  if (max == null) return null;
  const used = what === "products" ? business.usage.activeProducts : business.usage.stores;
  const tone = used >= max ? "danger" : used >= max * 0.9 ? "warning" : "neutral";
  return <Badge tone={tone} text={`${business.limits.name}: ${used}/${max} ${what === "products" ? "active products" : "stores"}`} />;
}

export function UpgradeNotice({ message, onDismiss }: { message: string; onDismiss?: () => void }) {
  return (
    <View
      style={{
        backgroundColor: colors.warningBg,
        borderRadius: radius,
        padding: space.lg,
        gap: space.sm,
        borderWidth: 1,
        borderColor: "#FCD34D",
      }}
    >
      <Text style={[s.h2, { color: colors.warning }]}>Upgrade to Pro</Text>
      <Text style={s.body}>{message}</Text>
      <Text style={s.muted}>Online upgrades are coming soon. Contact support to switch to Pro.</Text>
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <Button title="Compare plans" variant="secondary" onPress={() => router.push("/plans")} />
        {onDismiss ? <Button title="Dismiss" variant="ghost" onPress={onDismiss} /> : null}
      </View>
    </View>
  );
}
