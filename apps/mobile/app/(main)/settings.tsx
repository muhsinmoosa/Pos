import { useCallback, useState } from "react";
import { Alert, Pressable, ScrollView, Text, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import type { Member, Store } from "@pos/api-client";
import { api } from "../../src/api";
import { useStore } from "../../src/session";
import { isPlanLimit, planLimitMessage, showError } from "../../src/errors";
import { UpgradeNotice, UsageBadge } from "../../src/UpgradeNotice";
import { useOutbox } from "../../src/outbox";
import { API_URL } from "../../src/config";
import { Badge, Button, Card, Chips, Field, H2, Muted, Row, s } from "../../src/ui";
import { colors, space } from "../../src/theme";

export default function Settings() {
  const { me, store, business, refreshMe, selectStore, signOut } = useStore();
  const bid = store.businessId;
  const isBizAdmin = business?.role === "owner" || business?.role === "admin";
  const pending = useOutbox().length;

  const [stores, setStores] = useState<Store[]>([]);
  const [storeMembers, setStoreMembers] = useState<Member[]>([]);
  const [bizMembers, setBizMembers] = useState<Member[]>([]);
  const [limitMsg, setLimitMsg] = useState<string | null>(null);

  const [newStore, setNewStore] = useState("");
  const [addingStore, setAddingStore] = useState(false);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"cashier" | "manager" | "admin">("cashier");
  const [addingStaff, setAddingStaff] = useState(false);

  const load = useCallback(() => {
    api.stores(bid).then(setStores, () => {});
    api.storeMembers(store.id).then(setStoreMembers, () => {});
    if (isBizAdmin) api.businessMembers(bid).then(setBizMembers, () => {});
    refreshMe().catch(() => {});
  }, [bid, store.id, isBizAdmin, refreshMe]);
  useFocusEffect(load);

  const addStore = async () => {
    setAddingStore(true);
    try {
      await api.createStore(bid, { name: newStore.trim(), timezone: store.timezone });
      setNewStore("");
      load();
    } catch (e) {
      if (isPlanLimit(e)) setLimitMsg(planLimitMessage(e));
      else showError(e, "Could not add store");
    } finally {
      setAddingStore(false);
    }
  };

  const addStaff = async () => {
    setAddingStaff(true);
    try {
      if (role === "admin") await api.addBusinessMember(bid, email.trim(), "admin");
      else await api.addStoreMember(store.id, email.trim(), role);
      setEmail("");
      load();
    } catch (e) {
      showError(e, "Could not add staff");
    } finally {
      setAddingStaff(false);
    }
  };

  const removeMember = (mem: Member, fromBusiness: boolean) =>
    Alert.alert(`Remove ${mem.email}?`, fromBusiness ? "They lose admin access to the business." : `They lose access to ${store.name}.`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Remove",
        style: "destructive",
        onPress: async () => {
          try {
            if (fromBusiness) await api.removeBusinessMember(bid, mem.userId);
            else await api.removeStoreMember(store.id, mem.userId);
            load();
          } catch (e) {
            showError(e);
          }
        },
      },
    ]);

  const memberRow = (mem: Member, fromBusiness: boolean) => (
    <Row key={`${fromBusiness}-${mem.userId}`} style={{ justifyContent: "space-between", minHeight: 44 }}>
      <View style={{ flex: 1 }}>
        <Text style={s.body}>{mem.name || mem.email}</Text>
        <Muted>{mem.name ? mem.email : ""}</Muted>
      </View>
      <Badge text={mem.role} />
      {mem.userId !== me?.user.id && mem.role !== "owner" ? (
        <Pressable onPress={() => removeMember(mem, fromBusiness)} hitSlop={10}>
          <Text style={{ color: colors.danger, paddingHorizontal: space.sm }}>Remove</Text>
        </Pressable>
      ) : null}
    </Row>
  );

  return (
    <ScrollView style={s.screen} contentContainerStyle={[s.content, { maxWidth: 720, width: "100%", alignSelf: "center" }]} keyboardShouldPersistTaps="handled">
      {business ? (
        <Card style={{ gap: space.sm }}>
          <Row style={{ justifyContent: "space-between" }}>
            <H2>{business.name}</H2>
            <Badge text={business.limits.name} tone={business.plan === "pro" ? "success" : "neutral"} />
          </Row>
          <Muted>
            {business.currency} · prices {business.pricesIncludeTax ? "include" : "exclude"} tax
          </Muted>
          <UsageBadge business={business} what="stores" />
          <UsageBadge business={business} what="products" />
          <Button title="Compare plans" variant="secondary" onPress={() => router.push("/plans")} />
        </Card>
      ) : null}

      {limitMsg ? <UpgradeNotice message={limitMsg} onDismiss={() => setLimitMsg(null)} /> : null}

      <Card style={{ gap: space.sm }}>
        <H2>Stores</H2>
        {stores.map((st) => (
          <Pressable key={st.id} onPress={() => selectStore(st.id)}>
            <Row style={{ justifyContent: "space-between", minHeight: 44 }}>
              <View style={{ flex: 1 }}>
                <Text style={s.body}>{st.name}</Text>
                <Muted>
                  {st.code} · {st.timezone}
                </Muted>
              </View>
              {st.id === store.id ? <Badge text="Current" tone="success" /> : <Text style={{ color: colors.primary }}>Switch</Text>}
            </Row>
          </Pressable>
        ))}
        {isBizAdmin ? (
          <Row style={{ alignItems: "flex-end" }}>
            <View style={{ flex: 1 }}>
              <Field label="New store name" value={newStore} onChangeText={setNewStore} placeholder="Branch 2" />
            </View>
            <Button title="Add" onPress={addStore} loading={addingStore} disabled={!newStore.trim()} style={{ marginBottom: space.md }} />
          </Row>
        ) : null}
      </Card>

      <Card style={{ gap: space.sm }}>
        <H2>Staff · {store.name}</H2>
        {storeMembers.map((mm) => memberRow(mm, false))}
        {isBizAdmin && bizMembers.length ? (
          <>
            <Muted>Business owners and admins (all stores)</Muted>
            {bizMembers.map((mm) => memberRow(mm, true))}
          </>
        ) : null}
        <Field label="Add by email" value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" placeholder="name@example.com" />
        <Chips
          options={isBizAdmin && business?.role === "owner" ? (["cashier", "manager", "admin"] as const) : (["cashier", "manager"] as const)}
          value={role}
          onChange={setRole}
          labels={{ admin: "admin (all stores)" }}
        />
        <Muted>They sign in with this email; the store then appears in their app.</Muted>
        <Button title="Add staff" onPress={addStaff} loading={addingStaff} disabled={!/^\S+@\S+\.\S+$/.test(email.trim())} />
      </Card>

      <Card style={{ gap: space.sm }}>
        <H2>Account</H2>
        <Text style={s.body}>{me?.user.email}</Text>
        <Muted>Server: {API_URL}</Muted>
        {pending ? <Badge text={`${pending} sale(s) pending sync`} tone="warning" /> : null}
        <Button title="Switch store" variant="secondary" onPress={() => router.push("/stores")} />
        <Button
          title="Sign out"
          variant="danger"
          onPress={() =>
            Alert.alert(
              "Sign out?",
              pending ? `${pending} offline sale(s) are still waiting to sync. They stay on this device and are sent after you sign in again.` : undefined,
              [
                { text: "Cancel", style: "cancel" },
                { text: "Sign out", style: "destructive", onPress: signOut },
              ],
            )
          }
        />
      </Card>
    </ScrollView>
  );
}
