// Small building blocks shared by the core screens (customers, shift, reports, settings).
import { useCallback, useState, type ReactNode } from "react";
import { Pressable, RefreshControl, ScrollView, Text, View } from "react-native";
import { useFocusEffect } from "expo-router";
import { errorMessage } from "./errors";
import { formatMoney } from "./format";
import { useSession } from "./session";
import { Card, H2, Muted, Row, s } from "./ui";
import { colors, space } from "./theme";

/** Money in the current business's currency. */
export function useMoney() {
  const { business } = useSession();
  const currency = business?.currency ?? "INR";
  return { currency, m: (v: number) => formatMoney(v, currency) };
}

/** Loads data when the screen is focused, with pull-to-refresh state. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(() => {
    setLoading(true);
    load()
      .then((d) => (setData(d), setError("")))
      .catch((e) => setError(errorMessage(e)))
      .finally(() => setLoading(false));
  }, deps);
  useFocusEffect(run);
  return { data, error, loading, reload: run, setData };
}

export function Screen({ children, loading, onRefresh }: { children: ReactNode; loading?: boolean; onRefresh?: () => void }) {
  return (
    <ScrollView
      style={s.screen}
      contentContainerStyle={[s.content, { maxWidth: 820, width: "100%", alignSelf: "center" }]}
      keyboardShouldPersistTaps="handled"
      refreshControl={onRefresh ? <RefreshControl refreshing={!!loading} onRefresh={onRefresh} /> : undefined}
    >
      {children}
    </ScrollView>
  );
}

export function ErrorText({ text }: { text?: string }) {
  return text ? <Text style={{ color: colors.danger }}>{text}</Text> : null;
}

/** label … value line. */
export function KV({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <Row style={{ justifyContent: "space-between", minHeight: 28 }}>
      <Text style={strong ? [s.body, { fontWeight: "700" }] : s.muted}>{label}</Text>
      <Text style={[s.body, strong && { fontWeight: "700" }, { fontVariant: ["tabular-nums"] }]}>{value}</Text>
    </Row>
  );
}

export function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card style={{ flexGrow: 1, flexBasis: 150, gap: 2 }}>
      <Muted>{label}</Muted>
      <Text style={{ fontSize: 22, fontWeight: "700", color: colors.text }}>{value}</Text>
      {sub ? <Muted>{sub}</Muted> : null}
    </Card>
  );
}

/** A tappable list row with a title, a line under it and something on the right. */
export function ListRow({ title, sub, right, onPress }: { title: string; sub?: string; right?: ReactNode; onPress?: () => void }) {
  return (
    <Pressable onPress={onPress} disabled={!onPress} style={({ pressed }) => [s.listItem, pressed && { opacity: 0.7 }]}>
      <Row style={{ justifyContent: "space-between" }}>
        <View style={{ flex: 1 }}>
          <Text style={s.body}>{title}</Text>
          {sub ? <Muted>{sub}</Muted> : null}
        </View>
        {typeof right === "string" ? <Text style={[s.body, { fontWeight: "600" }]}>{right}</Text> : right}
      </Row>
    </Pressable>
  );
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card style={{ gap: space.sm }}>
      <H2>{title}</H2>
      {children}
    </Card>
  );
}

export const methodName = (m: string) =>
  ({ cash: "Cash", card: "Card", upi: "UPI", bank: "Bank", cheque: "Cheque", other: "Other", account: "On account", points: "Points", voucher: "Voucher" })[m] ?? m;

export const PAY_METHODS = ["cash", "card", "upi", "bank", "cheque", "other"] as const;
