import { useState } from "react";
import { ScrollView, Text } from "react-native";
import { api } from "../src/api";
import { useSession } from "../src/session";
import { Button, Card, Chips, Field, H2, Muted, SwitchRow, s } from "../src/ui";
import { showError } from "../src/errors";
import { space } from "../src/theme";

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

  const submit = async () => {
    setBusy(true);
    try {
      if (existing) {
        const st = await api.createStore(existing.id, { name: storeName.trim(), timezone });
        await selectStore(st.id);
      } else {
        await api.createBusiness({
          name: businessName.trim(),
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

  const valid = storeName.trim() && (existing || businessName.trim());
  return (
    <ScrollView style={s.screen} contentContainerStyle={[s.content, { maxWidth: 560, width: "100%", alignSelf: "center" }]}>
      <Text style={s.body}>Welcome{me?.user.name ? `, ${me.user.name}` : ""}!</Text>
      <Muted>
        {existing
          ? `Add the first store for ${existing.name}.`
          : "Tell us about your shop. If you were invited as staff, ask the owner to add your email — your stores will then appear here."}
      </Muted>
      {!existing ? (
        <Card>
          <H2>Business</H2>
          <Field label="Business name" value={businessName} onChangeText={setBusinessName} placeholder="Sharma General Store" />
          <Text style={s.label}>Currency</Text>
          <Chips options={CURRENCIES} value={currency} onChange={setCurrency} labels={Object.fromEntries(CURRENCIES.map((c) => [c, c]))} />
          <SwitchRow label="Prices include tax" value={pricesIncludeTax} onChange={setPricesIncludeTax} />
        </Card>
      ) : null}
      <Card>
        <H2>First store</H2>
        <Field label="Store name" value={storeName} onChangeText={setStoreName} />
        <Field label="Time zone" value={timezone} onChangeText={setTimezone} autoCapitalize="none" hint="IANA name, e.g. Asia/Kolkata" />
      </Card>
      <Button title={existing ? "Create store" : "Create business"} big onPress={submit} loading={busy} disabled={!valid} />
      <Button title="Refresh" variant="secondary" onPress={() => refreshMe().catch(showError)} />
      <Button title="Sign out" variant="ghost" onPress={signOut} style={{ marginBottom: space.xl }} />
    </ScrollView>
  );
}
