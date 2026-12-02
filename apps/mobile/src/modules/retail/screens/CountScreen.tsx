import { useCallback, useEffect, useState } from "react";
import { Alert, FlatList, Pressable, Text, TextInput, Vibration, View } from "react-native";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { ApiError, type CountLine, type StockCount } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { hasRole } from "../../../roles";
import { formatMoney, formatQty, parseQty } from "../../../format";
import { errorMessage, showError } from "../../../errors";
import { Scanner } from "../../../Scanner";
import { Prompt } from "../../../Prompt";
import { Badge, Button, Chips, Loading, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";

/** One stock count: scan to count (packs count as their size, scale labels as their weight), variance, apply. */
export function CountScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const navigation = useNavigation();
  const { store, currency, roles } = useStore();
  // Applying changes stock: managers (and owners/admins).
  const mayApply = hasRole(roles, "manager");
  const [count, setCount] = useState<StockCount | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [scanning, setScanning] = useState(false);
  const [editing, setEditing] = useState<CountLine | null>(null);
  const [only, setOnly] = useState<"all" | "variance">("all");
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState("");

  const load = useCallback(() => {
    api.retail.count(store.id, id).then(
      (c) => {
        setCount(c);
        navigation.setOptions({ title: `Count #${c.number}` });
      },
      (e) => setError(errorMessage(e)),
    );
  }, [store.id, id, navigation]);
  useEffect(load, [load]);

  const upsert = (line: CountLine) =>
    setCount((c) => {
      if (!c) return c;
      const lines = c.lines ?? [];
      const i = lines.findIndex((l) => l.productId === line.productId);
      const next = i >= 0 ? lines.map((l, j) => (j === i ? line : l)) : [line, ...lines];
      return { ...c, lines: next, linesCounted: next.length, varianceValue: next.reduce((a, l) => a + l.varianceValue, 0) };
    });

  const countCode = async (c: string) => {
    const x = c.trim();
    if (!x) return;
    try {
      const line = await api.retail.countItem(store.id, id, { code: x });
      upsert(line);
      setLast(`${line.name}: ${formatQty(line.counted, line.unit)}`);
    } catch (e) {
      Vibration.vibrate(300);
      setLast(e instanceof ApiError && e.status === 404 ? `Unknown code ${x}` : errorMessage(e));
    }
  };

  const setCounted = async (line: CountLine, text: string) => {
    setEditing(null);
    const q = parseQty(text);
    if (!Number.isFinite(q) || q < 0) return;
    try {
      upsert(await api.retail.countItem(store.id, id, { productId: line.productId, quantity: q, set: true }));
    } catch (e) {
      showError(e);
    }
  };

  const finish = (what: "apply" | "cancel") =>
    Alert.alert(
      what === "apply" ? "Apply this count?" : "Cancel this count?",
      what === "apply" ? "Stock of every counted item is set to what was counted." : "Nothing changes in stock.",
      [
        { text: "Back", style: "cancel" },
        {
          text: what === "apply" ? "Apply" : "Cancel count",
          style: what === "apply" ? "default" : "destructive",
          onPress: async () => {
            setBusy(true);
            try {
              if (what === "apply") await api.retail.applyCount(store.id, id);
              else await api.retail.cancelCount(store.id, id);
              router.back();
            } catch (e) {
              showError(e);
            } finally {
              setBusy(false);
            }
          },
        },
      ],
    );

  if (error) return <Muted>{error}</Muted>;
  if (!count) return <Loading />;
  const open = count.status === "open";
  const lines = (count.lines ?? []).filter((l) => only === "all" || l.variance !== 0);

  return (
    <View style={s.screen}>
      <FlatList
        data={lines}
        keyExtractor={(l) => l.productId}
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={
          <View style={{ padding: space.md, gap: space.sm }}>
            <Row style={{ justifyContent: "space-between" }}>
              <Text style={s.h2}>{count.name || `Count #${count.number}`}</Text>
              <Badge text={count.status} tone={open ? "warning" : count.status === "applied" ? "success" : "neutral"} />
            </Row>
            <Muted>
              {count.linesCounted} item(s) counted · variance {formatMoney(count.varianceValue, currency)}
            </Muted>
            {open ? (
              <>
                <Row>
                  <TextInput
                    value={code}
                    onChangeText={setCode}
                    onSubmitEditing={() => countCode(code).then(() => setCode(""))}
                    placeholder="Type a barcode"
                    placeholderTextColor={colors.muted}
                    keyboardType="number-pad"
                    blurOnSubmit={false}
                    style={[s.input, { flex: 1 }]}
                  />
                  <Button title="Scan" onPress={() => setScanning(true)} style={{ minWidth: 88 }} />
                </Row>
                {last ? <Muted>Last: {last}</Muted> : null}
              </>
            ) : null}
            <Chips options={["all", "variance"] as const} value={only} onChange={setOnly} labels={{ all: "All counted", variance: "Variances" }} />
          </View>
        }
        ListEmptyComponent={<Muted>{"   "}Nothing counted yet. Scan items to count them.</Muted>}
        renderItem={({ item: l }) => (
          <Pressable style={s.listItem} disabled={!open} onPress={() => setEditing(l)}>
            <Row style={{ justifyContent: "space-between" }}>
              <View style={{ flex: 1 }}>
                <Text style={[s.body, { fontWeight: "600" }]}>{l.name}</Text>
                <Muted>
                  Expected {formatQty(l.expected, l.unit)} · counted {formatQty(l.counted, l.unit)}
                </Muted>
              </View>
              <View style={{ alignItems: "flex-end" }}>
                <Text style={[s.body, { fontWeight: "700", color: l.variance < 0 ? colors.danger : l.variance > 0 ? colors.success : colors.text }]}>
                  {l.variance > 0 ? "+" : ""}
                  {formatQty(l.variance, l.unit)}
                </Text>
                {l.varianceValue ? <Muted>{formatMoney(l.varianceValue, currency)}</Muted> : null}
              </View>
            </Row>
          </Pressable>
        )}
        ListFooterComponent={
          open ? (
            <View style={{ padding: space.md, gap: space.sm }}>
              {mayApply ? (
                <Button title="Apply count to stock" big loading={busy} disabled={!count.linesCounted} onPress={() => finish("apply")} />
              ) : (
                <Muted>A manager applies the count.</Muted>
              )}
              <Button title="Cancel count" variant="danger" disabled={busy} onPress={() => finish("cancel")} />
            </View>
          ) : undefined
        }
      />
      <Scanner visible={scanning} continuous onClose={() => setScanning(false)} onScan={countCode} title="Scan to count" />
      <Prompt
        visible={!!editing}
        title="Counted quantity"
        message={editing ? `${editing.name} (${editing.unit})` : undefined}
        initial={editing ? String(editing.counted) : ""}
        onCancel={() => setEditing(null)}
        onSubmit={(t) => editing && setCounted(editing, t)}
      />
    </View>
  );
}
