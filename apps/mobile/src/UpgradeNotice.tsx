import { Text, View } from "react-native";
import { router } from "expo-router";
import type { Business, LimitKey } from "@pos/api-client";
import { limitName, planName } from "./moduleInfo";
import { Badge, Button, s } from "./ui";
import { colors, radius, space } from "./theme";

/** Usage vs the plan limit for one limit key ("stores", "retail.active_products", "restaurant.menu_items"…). Nothing when unlimited. */
export function UsageBadge({ business, limit }: { business: Business | null; limit: LimitKey }) {
  if (!business) return null;
  const max = business.limits?.[limit];
  if (max == null) return null;
  const used = business.usage?.[limit] ?? 0;
  const tone = used >= max ? "danger" : used >= max * 0.9 ? "warning" : "neutral";
  return <Badge tone={tone} text={`${planName(business.plan)}: ${used}/${max} ${limitName(limit).toLowerCase()}`} />;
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
