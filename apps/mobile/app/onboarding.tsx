import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { ModuleId } from "@pos/api-client";
import { api } from "../src/api";
import { useSession } from "../src/session";
import { Button, Card, Chips, Field, H2, Muted, SwitchRow, s } from "../src/ui";
import { showError } from "../src/errors";
import { colors, radius, space } from "../src/theme";
import { useModuleInfo } from "../src/moduleInfo";
import { findModule } from "../src/modules/registry";

const CURRENCIES = ["INR", "USD", "EUR", "GBP", "AED", "SGD"] as const;
const deviceTimezone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};

/** First run: create the business and its first store (or just a store if the business exists). */
export default function Onboarding() {
  const { me, refreshMe, selectStore, signOut } = useSession();
  const existing = me?.businesses.find((b) => b.role === "owner" || b.role === "admin") ?? null;
  const [businessName, setBusinessName] = useState("");
  const [currency, setCurrency] = useState<(typeof CURRENCIES)[number]>("INR");
  const [pricesIncludeTax, setPricesIncludeTax] = useState(true);
  const [storeName, setStoreName] = useState("Main store");
  const [timezone, setTimezone] = useState(deviceTimezone());
  const [busy, setBusy] = useState(false);
  const infos = useModuleInfo();
  const [kinds, setKinds] = useState<string[]>(["retail"]);
  // Modules the server offers and this app has screens for.
  const offered = (infos ?? []).filter((m) => m.id !== "core" && findModule(m.id));
  const toggleKind = (id: string) => setKinds((k) => (k.includes(id) ? k.filter((x) => x !== id) : [...k, id]));

  const submit = async () => {
    setBusy(true);
    try {
      if (existing) {
        const st = await api.createStore(existing.id, { name: storeName.trim(), timezone });
        await selectStore(st.id);
      } else {
        await api.createBusiness({
          name: businessName.trim(),
          modules: kinds as ModuleId[],
          currency,
          pricesIncludeTax,
          storeName: storeName.trim(),
          timezone,
        });
      }
      const m = await refreshMe();
      if (m && m.stores.length === 1) await selectStore(m.stores[0].id);
    } catch (e) {
      showError(e, "Could not finish setup");
    } finally {
      setBusy(false);
    }
  };

  const valid = storeName.trim() && (existing || (businessName.trim() && kinds.length > 0));
  return (
    <ScrollView style={s.screen} contentContainerStyle={[s.content, { maxWidth: 560, width: "100%", alignSelf: "center" }]}>
      <Text style={s.body}>Welcome{me?.user.name ? `, ${me.user.name}` : ""}!</Text>
      <Muted>
        {existing
          ? `Add the first store for ${existing.name}.`
          : "Tell us about your business. If you were invited as staff, ask the owner to add your email — your stores will then appear here."}
      </Muted>
      {!existing ? (
        <Card>
          <H2>Business</H2>
          <Text style={s.label}>What kind of business? (choose one or more)</Text>
          <View style={{ gap: space.sm, marginBottom: space.md }}>
            {offered.length === 0 ? <Muted>Loading…</Muted> : null}
            {offered.map((m) => {
              const on = kinds.includes(m.id);
              const app = findModule(m.id);
              return (
                <Pressable
                  key={m.id}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: on }}
                  onPress={() => toggleKind(m.id)}
                  style={{
                    borderWidth: 2,
                    borderColor: on ? colors.primary : colors.border,
                    backgroundColor: on ? colors.chip : colors.card,
                    borderRadius: radius,
                    padding: space.md,
                  }}
                >
                  <Text style={s.h2}>
                    {on ? "☑ " : "☐ "}
                    {app?.kind ?? m.name}
                  </Text>
                  <Muted>{app?.blurb ?? m.description}</Muted>
                </Pressable>
              );
            })}
          </View>
          <Field label="Business name" value={businessName} onChangeText={setBusinessName} placeholder="Sharma General Store" />
          <Text style={s.label}>Currency</Text>
          <Chips options={CURRENCIES} value={currency} onChange={setCurrency} labels={Object.fromEntries(CURRENCIES.map((c) => [c, c]))} />
          <SwitchRow label="Prices include tax" value={pricesIncludeTax} onChange={setPricesIncludeTax} />
        </Card>
      ) : null}
      <Card>
        <H2>First location</H2>
        <Field label="Location name" value={storeName} onChangeText={setStoreName} />
        <Field label="Time zone" value={timezone} onChangeText={setTimezone} autoCapitalize="none" hint="IANA name, e.g. Asia/Kolkata" />
      </Card>
      <Button title={existing ? "Create store" : "Create business"} big onPress={submit} loading={busy} disabled={!valid} />
      <Button title="Refresh" variant="secondary" onPress={() => refreshMe().catch(showError)} />
      <Button title="Sign out" variant="ghost" onPress={signOut} style={{ marginBottom: space.xl }} />
    </ScrollView>
  );
}
