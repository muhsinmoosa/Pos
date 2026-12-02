import { useEffect, useState } from "react";
import { Alert, Text } from "react-native";
import type { Business, TaxRate } from "@pos/api-client";
import { api } from "../../src/api";
import { ErrorText, ListRow, Screen, Section, useLoad } from "../../src/core";
import { errorMessage, showError } from "../../src/errors";
import { formatPercentBps } from "../../src/format";
import { isBusinessAdmin } from "../../src/roles";
import { useStore } from "../../src/session";
import { Button, Chips, Field, Muted, SwitchRow } from "../../src/ui";

const gstinRe = /^[0-9]{2}[A-Z0-9]{10}[0-9A-Z]Z[0-9A-Z]$/;
const ROUND = ["0", "5", "10", "50", "100", "1000"] as const;

/** Legal and tax details, tax rates, this location's registration and the caller's approval PIN. */
export default function BusinessScreen() {
  const { business, roles, refreshMe } = useStore();
  const admin = isBusinessAdmin(roles);
  return (
    <Screen>
      {admin && business ? <Details business={business} onSaved={() => void refreshMe()} /> : null}
      {admin && business ? <Rates business={business} /> : null}
      {admin ? <StoreTax onSaved={() => void refreshMe()} /> : null}
      {business ? <Pin bid={business.id} /> : null}
      {!admin ? <Muted>Business details are managed by its owners and admins.</Muted> : null}
      <Text> </Text>
    </Screen>
  );
}

function Details({ business, onSaved }: { business: Business; onSaved: () => void }) {
  const presets = useLoad(() => api.taxPresets(), []);
  const [f, setF] = useState(business);
  const [err, setErr] = useState("");
  useEffect(() => setF(business), [business]);
  const countries = presets.data?.map((p) => p.country) ?? [];
  const bad = f.country === "IN" && f.taxId !== "" && !gstinRe.test(f.taxId);
  const save = () =>
    api.updateBusiness(business.id, f).then(
      () => (setErr(""), onSaved(), Alert.alert("Saved")),
      (e) => setErr(errorMessage(e)),
    );
  return (
    <Section title="Legal and tax details">
      <Muted>Country</Muted>
      <Chips
        options={["", ...countries] as string[]}
        value={f.country}
        onChange={(country) => setF({ ...f, country, taxIdLabel: presets.data?.find((p) => p.country === country)?.taxIdLabel ?? "Tax ID" })}
        labels={{ "": "Other" }}
      />
      {!countries.includes(f.country) ? <Field label="Country code (2 letters)" value={f.country} onChangeText={(c) => setF({ ...f, country: c.toUpperCase() })} maxLength={2} /> : null}
      <Field label="Legal name" value={f.legalName} onChangeText={(legalName) => setF({ ...f, legalName })} />
      <Field label={f.taxIdLabel || "Tax ID"} value={f.taxId} onChangeText={(t) => setF({ ...f, taxId: t.toUpperCase() })} autoCapitalize="characters" hint={bad ? "A GSTIN is 15 characters" : undefined} />
      <Field label="Region / state code" value={f.region} onChangeText={(region) => setF({ ...f, region })} />
      <Field label="Address" value={f.address} onChangeText={(address) => setF({ ...f, address })} multiline />
      <Field label="Food licence (FSSAI…)" value={f.foodLicence} onChangeText={(foodLicence) => setF({ ...f, foodLicence })} />
      <Muted>Round bills to (minor units)</Muted>
      <Chips options={ROUND} value={String(f.roundTo) as (typeof ROUND)[number]} onChange={(v) => setF({ ...f, roundTo: Number(v) })} labels={{ "0": "Off" }} />
      <SwitchRow label="Prices include tax" value={f.pricesIncludeTax} onChange={(pricesIncludeTax) => setF({ ...f, pricesIncludeTax })} />
      <ErrorText text={err} />
      <Button title="Save" onPress={() => void save()} disabled={bad} />
    </Section>
  );
}

function Rates({ business }: { business: Business }) {
  const rates = useLoad(() => api.taxRates(business.id), [business.id]);
  const [f, setF] = useState({ name: "", pct: "", inter: "" });
  const comps = (r: TaxRate) => r.components.map((c) => `${c.name} ${formatPercentBps(c.rateBps)}`).join(" + ");
  const add = async () => {
    try {
      const bps = Math.round(Number(f.pct) * 100);
      const inter = f.inter.trim();
      await api.createTaxRate(business.id, {
        name: f.name.trim(),
        components: business.country === "IN" ? [{ name: "CGST", rateBps: bps / 2 }, { name: "SGST", rateBps: bps / 2 }] : [{ name: inter ? "Tax" : f.name.trim().split(" ")[0] || "Tax", rateBps: bps }],
        interComponents: business.country === "IN" ? [{ name: "IGST", rateBps: bps }] : null,
      });
      setF({ name: "", pct: "", inter: "" });
      rates.reload();
    } catch (e) {
      showError(e);
    }
  };
  const toggle = (r: TaxRate) =>
    api.updateTaxRate(business.id, r.id, { name: r.name, components: r.components, interComponents: r.interComponents, archived: !r.archived }).then(rates.reload, (e) => showError(e));
  return (
    <Section title="Tax rates">
      <ErrorText text={rates.error} />
      {(rates.data ?? []).map((r) => (
        <ListRow key={r.id} title={`${r.name}${r.archived ? " (archived)" : ""}`} sub={comps(r)} right={r.archived ? "Restore" : "Archive"} onPress={() => void toggle(r)} />
      ))}
      {business.country ? <Button title={`Add the ${business.country} standard rates`} variant="secondary" onPress={() => void api.applyTaxPreset(business.id, business.country).then(rates.reload, (e) => showError(e))} /> : null}
      <Field label="New rate name" value={f.name} onChangeText={(name) => setF({ ...f, name })} placeholder="GST 12%" />
      <Field label="Rate %" value={f.pct} onChangeText={(pct) => setF({ ...f, pct })} keyboardType="decimal-pad" hint={business.country === "IN" ? "Split into CGST + SGST; IGST for other states" : undefined} />
      <Button title="Add rate" onPress={() => void add()} disabled={!f.name.trim() || !(Number(f.pct) >= 0) || f.pct === ""} />
      <Muted>Rates with several components are easier to set up on the desktop.</Muted>
    </Section>
  );
}

function StoreTax({ onSaved }: { onSaved: () => void }) {
  const { store } = useStore();
  const [f, setF] = useState({ region: store.region, taxId: store.taxId, foodLicence: store.foodLicence, requireShift: store.requireShift });
  const save = () =>
    api.updateStore(store.id, { name: store.name, code: store.code, address: store.address, phone: store.phone, timezone: store.timezone, ...f }).then(
      () => (onSaved(), Alert.alert("Saved")),
      (e) => showError(e),
    );
  return (
    <Section title={`This location: ${store.name}`}>
      <Muted>Blank uses the business's details.</Muted>
      <Field label="Tax ID (own registration)" value={f.taxId} onChangeText={(t) => setF({ ...f, taxId: t.toUpperCase() })} autoCapitalize="characters" />
      <Field label="Region" value={f.region} onChangeText={(region) => setF({ ...f, region })} />
      <Field label="Food licence" value={f.foodLicence} onChangeText={(foodLicence) => setF({ ...f, foodLicence })} />
      <SwitchRow label="Require an open shift to take payments" value={f.requireShift} onChange={(requireShift) => setF({ ...f, requireShift })} />
      <Button title="Save" onPress={() => void save()} />
    </Section>
  );
}

function Pin({ bid }: { bid: string }) {
  const has = useLoad(() => api.hasPin(bid), [bid]);
  const [pin, setPin] = useState("");
  return (
    <Section title="My approval PIN">
      <Muted>Type it on a cashier's screen to approve voids, discounts, refunds and cash out. {has.data?.hasPin ? "You have one; a new one replaces it." : "You have none yet."}</Muted>
      <Field label="New PIN (4–8 digits)" value={pin} onChangeText={(t) => setPin(t.replace(/\D/g, ""))} keyboardType="number-pad" secureTextEntry maxLength={8} />
      <Button title="Save PIN" disabled={pin.length < 4} onPress={() => void api.setPin(bid, pin).then(() => (setPin(""), has.reload(), Alert.alert("PIN saved")), (e) => showError(e))} />
    </Section>
  );
}
