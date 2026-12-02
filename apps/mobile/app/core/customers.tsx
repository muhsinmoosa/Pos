import { useState } from "react";
import { FlatList, TextInput, View } from "react-native";
import { router } from "expo-router";
import { api } from "../../src/api";
import { ErrorText, ListRow, useLoad, useMoney } from "../../src/core";
import { useStore } from "../../src/session";
import { Badge, Button, Row, SwitchRow, s } from "../../src/ui";
import { space } from "../../src/theme";

/** Customers of the business: search, who owes; tap one for the statement. */
export default function Customers() {
  const { business } = useStore();
  const bid = business!.id;
  const { m } = useMoney();
  const [q, setQ] = useState("");
  const [due, setDue] = useState(false);
  const list = useLoad(() => api.customers(bid, { q, due, limit: 100 }), [bid, q, due]);
  return (
    <View style={s.screen}>
      <TextInput style={s.search} placeholder="Search name, phone or tax ID" value={q} onChangeText={setQ} onSubmitEditing={list.reload} returnKeyType="search" />
      <Row style={{ paddingHorizontal: space.md, justifyContent: "space-between" }}>
        <View style={{ flex: 1 }}>
          <SwitchRow label="Only those who owe" value={due} onChange={setDue} />
        </View>
        <Button title="+ New" variant="secondary" onPress={() => router.push("/core/customer?id=new")} />
      </Row>
      <ErrorText text={list.error} />
      <FlatList
        data={list.data?.items ?? []}
        keyExtractor={(c) => c.id}
        onRefresh={list.reload}
        refreshing={list.loading}
        renderItem={({ item: c }) => (
          <ListRow
            title={c.name}
            sub={[c.phone, c.points ? `${c.points} points` : ""].filter(Boolean).join(" · ")}
            right={c.balance > 0 ? <Badge text={`owes ${m(c.balance)}`} tone="warning" /> : undefined}
            onPress={() => router.push(`/core/customer?id=${c.id}`)}
          />
        )}
      />
    </View>
  );
}
