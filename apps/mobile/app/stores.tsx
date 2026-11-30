import { useEffect, useState } from "react";
import { FlatList, Pressable, Text, View } from "react-native";
import { router } from "expo-router";
import { useSession } from "../src/session";
import { Badge, Button, Muted, s } from "../src/ui";
import { space } from "../src/theme";
import { roleName } from "../src/moduleInfo";

export default function StorePicker() {
  const { me, store, selectStore, signOut } = useSession();
  const stores = me?.stores ?? [];

  const [picked, setPicked] = useState<string | null>(null);

  // Only one store: nothing to choose.
  useEffect(() => {
    if (!store && stores.length === 1) pick(stores[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, stores]);

  // Leave once the session reflects the choice (the register only becomes reachable then).
  useEffect(() => {
    if (picked && store?.id === picked) {
      setPicked(null);
      if (router.canGoBack()) router.back();
      else router.replace("/");
    }
  }, [picked, store]);

  const pick = async (id: string) => {
    await selectStore(id);
    setPicked(id);
  };

  return (
    <View style={s.screen}>
      <FlatList
        data={stores}
        keyExtractor={(x) => x.id}
        ListHeaderComponent={<Muted>{"\n"}  Which store are you working in?</Muted>}
        renderItem={({ item }) => {
          const biz = me?.businesses.find((b) => b.id === item.businessId);
          return (
            <Pressable style={s.listItem} onPress={() => pick(item.id)}>
              <View style={[s.row, { justifyContent: "space-between" }]}>
                <View style={{ flex: 1 }}>
                  <Text style={s.h2}>{item.name}</Text>
                  <Muted>
                    {biz?.name ?? ""} · {item.code} · {item.role}
                  </Muted>
                </View>
                {store?.id === item.id ? <Badge text="Current" tone="success" /> : null}
              </View>
            </Pressable>
          );
        }}
      />
      <View style={{ padding: space.lg }}>
        <Button title="Sign out" variant="danger" onPress={signOut} />
      </View>
    </View>
  );
}
