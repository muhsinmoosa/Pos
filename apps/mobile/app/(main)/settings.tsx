import { useCallback, useState } from "react";
import { Alert, Pressable, ScrollView, Switch, Text, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import type { Member, ModuleId, Store, StoreRole } from "@pos/api-client";
import { api } from "../../src/api";
import { useStore } from "../../src/session";
import { isPlanLimit, planLimitMessage, showError } from "../../src/errors";
import { UpgradeNotice, UsageBadge } from "../../src/UpgradeNotice";
import { useOutbox } from "../../src/modules/retail/outbox";
import { planName, roleInfo, roleName, useModuleInfo } from "../../src/moduleInfo";
import { hasRole, isBusinessAdmin } from "../../src/roles";
import { API_URL } from "../../src/config";
import { Badge, Button, Card, Chips, Field, H2, Muted, Row, s } from "../../src/ui";
import { colors, space } from "../../src/theme";

/** Limits that apply to the business: core ones ("stores") plus those of modules it has on. */
const relevantLimit = (key: string, modules: string[]) => !key.includes(".") || modules.includes(key.split(".")[0]);

export default function Settings() {
  const { me, store, business, roles, refreshMe, selectStore, signOut } = useStore();
  const bid = store.businessId;
  const isBizAdmin = isBusinessAdmin(roles);
  const pending = useOutbox().length;
  const infos = useModuleInfo();
  const enabled = business?.modules ?? [];

  const [stores, setStores] = useState<Store[]>([]);
  const [storeMembers, setStoreMembers] = useState<Member[]>([]);
  const [bizMembers, setBizMembers] = useState<Member[]>([]);
  const [limitMsg, setLimitMsg] = useState<string | null>(null);

  const [newStore, setNewStore] = useState("");
  const [addingStore, setAddingStore] = useState(false);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<string>("");
  const [addingStaff, setAddingStaff] = useState(false);
  const [togglingModule, setTogglingModule] = useState<string | null>(null);

  const load = useCallback(() => {
    api.stores(bid).then(setStores, () => {});
    api.storeMembers(store.id).then(setStoreMembers, () => {});
    if (isBizAdmin) api.businessMembers(bid).then(setBizMembers, () => {});
    refreshMe().catch(() => {});
  }, [bid, store.id, isBizAdmin, refreshMe]);
  useFocusEffect(load);

  // Roles that can be given here: core (manager) + each enabled module's; elevated ones only by owners/admins.
  const grantable = (infos ?? [])
    .filter((m) => m.id === "core" || enabled.includes(m.id as ModuleId))
    .flatMap((m) => m.roles)
    .filter((r) => isBizAdmin || !r.elevated)
    .map((r) => r.id as string);
  const roleOptions = business?.role === "owner" ? [...grantable, "admin"] : grantable;
  const pickedRole = roleOptions.includes(role) ? role : roleOptions[0] ?? "";

  const toggleModule = async (id: ModuleId, on: boolean) => {
    const run = async () => {
      setTogglingModule(id);
      try {
        if (on) await api.enableModule(bid, id);
        else await api.disableModule(bid, id);
        await refreshMe();
      } catch (e) {
        showError(e, on ? "Could not turn on" : "Could not turn off");
      } finally {
        setTogglingModule(null);
      }
    };
    if (on) return run();
    Alert.alert(
      `Turn off ${infos?.find((m) => m.id === id)?.name ?? id}?`,
      "Its screens disappear for everyone. Its data is kept and comes back when you turn it on again.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Turn off", style: "destructive", onPress: run },
      ],
    );
  };

  const addStore = async () => {
    setAddingStore(true);
    try {
      await api.createStore(bid, { name: newStore.trim(), timezone: store.timezone });
      setNewStore("");
      load();
    } catch (e) {
      if (isPlanLimit(e)) setLimitMsg(planLimitMessage(e));
      else showError(e, "Could not add location");
    } finally {
      setAddingStore(false);
    }
  };

  const addStaff = async () => {
    setAddingStaff(true);
    try {
      if (pickedRole === "admin") await api.addBusinessMember(bid, email.trim(), "admin");
      else await api.addStoreMember(store.id, email.trim(), pickedRole as StoreRole);
      setEmail("");
      load();
    } catch (e) {
      showError(e, "Could not add staff");
    } finally {
      setAddingStaff(false);
    }
  };

  const confirmRemove = (title: string, message: string, f: () => Promise<void>) =>
    Alert.alert(title, message, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Remove",
        style: "destructive",
        onPress: async () => {
          try {
            await f();
            load();
          } catch (e) {
            showError(e);
          }
        },
      },
    ]);

  const who = (m: Member) => m.name || m.email;
  // Elevated roles (manager) can only be taken away by owners/admins.
  const mayRemoveRole = (r: string) => isBizAdmin || !(roleInfo(r)?.elevated ?? r === "manager");

  const storeMemberRow = (mem: Member) => {
    const memberRoles = mem.roles?.length ? mem.roles : [mem.role];
    const self = mem.userId === me?.user.id;
    return (
      <View key={`s-${mem.userId}`} style={{ gap: space.xs, paddingVertical: space.xs }}>
        <Row style={{ justifyContent: "space-between", minHeight: 40 }}>
          <View style={{ flex: 1 }}>
            <Text style={s.body}>{who(mem)}</Text>
            {mem.name ? <Muted>{mem.email}</Muted> : null}
          </View>
          {!self && memberRoles.every(mayRemoveRole) ? (
            <Pressable
              hitSlop={10}
              onPress={() =>
                confirmRemove(`Remove ${who(mem)}?`, `They lose access to ${store.name}.`, () =>
                  api.removeStoreMember(store.id, mem.userId),
                )
              }
            >
              <Text style={{ color: colors.danger, paddingHorizontal: space.sm }}>Remove</Text>
            </Pressable>
          ) : null}
        </Row>
        <View style={s.chips}>
          {memberRoles.map((r) => {
            const removable = !self && memberRoles.length > 1 && mayRemoveRole(r);
            return (
              <Pressable
                key={r}
                disabled={!removable}
                onPress={() =>
                  confirmRemove(`Take away ${roleName(r)}?`, `${who(mem)} keeps their other roles here.`, () =>
                    api.removeStoreMember(store.id, mem.userId, r as StoreRole),
                  )
                }
                style={[s.chip, { minHeight: 32, backgroundColor: colors.chip, borderColor: colors.chip }]}
              >
                <Text style={[s.chipText, { fontSize: 13, color: colors.primary }]}>
                  {roleName(r)}
                  {removable ? "  ×" : ""}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    );
  };

  const bizMemberRow = (mem: Member) => (
    <Row key={`b-${mem.userId}`} style={{ justifyContent: "space-between", minHeight: 44 }}>
      <View style={{ flex: 1 }}>
        <Text style={s.body}>{who(mem)}</Text>
        {mem.name ? <Muted>{mem.email}</Muted> : null}
      </View>
      <Badge text={roleName(mem.role)} />
      {mem.userId !== me?.user.id && mem.role !== "owner" ? (
        <Pressable
          hitSlop={10}
          onPress={() =>
            confirmRemove(`Remove ${who(mem)}?`, "They lose admin access to the business.", () =>
              api.removeBusinessMember(bid, mem.userId),
            )
          }
        >
          <Text style={{ color: colors.danger, paddingHorizontal: space.sm }}>Remove</Text>
        </Pressable>
      ) : null}
    </Row>
  );

  const industryModules = (infos ?? []).filter((m) => m.id !== "core");

  // Core screens every business has (app/core/).
  const coreLinks: [string, string, boolean][] = [
    ["Customers", "/core/customers", true],
    ["Shift", "/core/shift", true],
    ["Vouchers", "/core/vouchers", true],
    ["Suppliers", "/core/suppliers", hasRole(roles, "manager")],
    ["Reports", "/core/reports", hasRole(roles, "manager")],
    ["Audit log", "/core/audit", isBizAdmin],
    [isBizAdmin ? "Tax & legal, my PIN" : "My approval PIN", "/core/business", true],
  ];

  return (
    <ScrollView
      style={s.screen}
      contentContainerStyle={[s.content, { maxWidth: 720, width: "100%", alignSelf: "center" }]}
      keyboardShouldPersistTaps="handled"
    >
      <Card style={{ gap: space.xs }}>
        <H2>Business</H2>
        {coreLinks
          .filter(([, , show]) => show)
          .map(([label, href]) => (
            <Pressable key={href} onPress={() => router.push(href as never)}>
              <Row style={{ justifyContent: "space-between", minHeight: 44 }}>
                <Text style={s.body}>{label}</Text>
                <Text style={{ color: colors.primary }}>›</Text>
              </Row>
            </Pressable>
          ))}
      </Card>
      {business ? (
        <Card style={{ gap: space.sm }}>
          <Row style={{ justifyContent: "space-between" }}>
            <H2>{business.name}</H2>
            <Badge text={planName(business.plan)} tone={business.plan === "pro" ? "success" : "neutral"} />
          </Row>
          <Muted>
            {business.currency} · prices {business.pricesIncludeTax ? "include" : "exclude"} tax
          </Muted>
          {Object.keys(business.limits ?? {})
            .filter((k) => relevantLimit(k, enabled))
            .map((k) => (
              <UsageBadge key={k} business={business} limit={k} />
            ))}
          <Button title="Compare plans" variant="secondary" onPress={() => router.push("/plans")} />
        </Card>
      ) : null}

      {limitMsg ? <UpgradeNotice message={limitMsg} onDismiss={() => setLimitMsg(null)} /> : null}

      {isBizAdmin && industryModules.length ? (
        <Card style={{ gap: space.sm }}>
          <H2>Modules</H2>
          <Muted>Turn on what your business uses. Turning one off keeps its data.</Muted>
          {industryModules.map((m) => {
            const on = enabled.includes(m.id as ModuleId);
            return (
              <Row key={m.id} style={{ justifyContent: "space-between", minHeight: 52 }}>
                <View style={{ flex: 1 }}>
                  <Text style={s.body}>{m.name}</Text>
                  <Muted>{m.description}</Muted>
                </View>
                <Switch
                  value={on}
                  disabled={togglingModule !== null || (on && enabled.length <= 1)}
                  onValueChange={(v) => toggleModule(m.id as ModuleId, v)}
                  trackColor={{ true: colors.primary }}
                />
              </Row>
            );
          })}
        </Card>
      ) : null}

      <Card style={{ gap: space.sm }}>
        <H2>Locations</H2>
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
              <Field label="New location name" value={newStore} onChangeText={setNewStore} placeholder="Branch 2" />
            </View>
            <Button title="Add" onPress={addStore} loading={addingStore} disabled={!newStore.trim()} style={{ marginBottom: space.md }} />
          </Row>
        ) : null}
      </Card>

      <Card style={{ gap: space.sm }}>
        <H2>Staff · {store.name}</H2>
        <Muted>People can hold several roles. Tap a role to take it away.</Muted>
        {storeMembers.map(storeMemberRow)}
        {isBizAdmin && bizMembers.length ? (
          <>
            <Muted>Business owners and admins (all locations)</Muted>
            {bizMembers.map(bizMemberRow)}
          </>
        ) : null}
        <Field label="Add by email" value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" placeholder="name@example.com" />
        {roleOptions.length ? (
          <Chips
            options={roleOptions}
            value={pickedRole}
            onChange={setRole}
            labels={Object.fromEntries(roleOptions.map((r) => [r, r === "admin" ? "Admin (all locations)" : roleName(r)]))}
          />
        ) : (
          <Muted>Loading roles…</Muted>
        )}
        {pickedRole && pickedRole !== "admin" ? <Muted>{roleInfo(pickedRole)?.description ?? ""}</Muted> : null}
        <Muted>They sign in with this email; the location then appears in their app. Adding someone who is already here gives them the extra role.</Muted>
        <Button
          title="Add staff"
          onPress={addStaff}
          loading={addingStaff}
          disabled={!pickedRole || !/^\S+@\S+\.\S+$/.test(email.trim())}
        />
      </Card>

      <Card style={{ gap: space.sm }}>
        <H2>Account</H2>
        <Text style={s.body}>{me?.user.email}</Text>
        <Muted>Server: {API_URL}</Muted>
        {pending ? <Badge text={`${pending} sale(s) pending sync`} tone="warning" /> : null}
        <Button title="Switch location" variant="secondary" onPress={() => router.push("/stores")} />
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
