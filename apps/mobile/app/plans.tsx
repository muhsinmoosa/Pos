import { useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import type { PlanInfo } from "@pos/api-client";
import { api } from "../src/api";
import { useSession } from "../src/session";
import { Badge, Card, H2, Loading, Muted, s } from "../src/ui";
import { errorMessage } from "../src/errors";
import { limitName, planName, useModuleInfo } from "../src/moduleInfo";
import { colors, space } from "../src/theme";

const lim = (n: number | null, what: string) => (n == null ? `Unlimited ${what}` : `${n} ${what}`);

/** Limits that matter to this business: core ones plus those of its modules (all of them before sign-up). */
const relevant = (key: string, modules: string[] | undefined) =>
  !key.includes(".") || !modules || modules.includes(key.split(".")[0]);

export default function Plans() {
  const { business } = useSession();
  useModuleInfo(); // limit names
  const [plans, setPlans] = useState<PlanInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.plans().then(setPlans, (e) => setError(errorMessage(e)));
  }, []);

  if (error) return <Muted>{error}</Muted>;
  if (!plans) return <Loading />;
  return (
    <ScrollView style={s.screen} contentContainerStyle={s.content}>
      {business ? (
        <Card>
          <H2>Your usage</H2>
          <Text style={s.body}>{planName(business.plan)} plan</Text>
          {Object.entries(business.limits ?? {})
            .filter(([k]) => relevant(k, business.modules))
            .map(([k, max]) => (
              <Text key={k} style={s.body}>
                • {limitName(k)}: {business.usage?.[k] ?? 0}
                {max == null ? "" : ` of ${max}`}
              </Text>
            ))}
        </Card>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md }}>
        {plans.map((p) => (
          <Card key={p.id} style={{ flexGrow: 1, flexBasis: 260, borderColor: business?.plan === p.id ? colors.primary : colors.border, borderWidth: 2 }}>
            <View style={[s.row, { justifyContent: "space-between" }]}>
              <H2>{p.name}</H2>
              {business?.plan === p.id ? <Badge text="Current plan" tone="success" /> : null}
            </View>
            {Object.entries(p.limits)
              .filter(([k]) => relevant(k, business?.modules))
              .map(([k, max]) => (
                <Text key={k} style={s.body}>
                  • {lim(max, limitName(k).toLowerCase())}
                </Text>
              ))}
          </Card>
        ))}
      </View>
      <Muted>Online upgrades are coming soon. Contact support to switch to Pro.</Muted>
    </ScrollView>
  );
}
