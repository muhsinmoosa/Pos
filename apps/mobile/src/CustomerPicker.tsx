import { useEffect, useState } from "react";
import { FlatList, Modal, Pressable, Text, View } from "react-native";
import type { Customer } from "@pos/api-client";
import { api } from "./api";
import { errorMessage } from "./errors";
import { formatMoney } from "./format";
import { useSession } from "./session";
import { Badge, Button, Field, Muted, Row, s } from "./ui";
import { colors, space } from "./theme";

/**
 * Pick or add the customer for a sale or an order (shared by every module; same idea as the desktop's
 * components/CustomerPicker.tsx). Shows what each one owes and their credit limit.
 */
export function CustomerPicker({ visible, onPick, onClose }: { visible: boolean; onPick: (c: Customer) => void; onClose: () => void }) {
  const { business } = useSession();
  const currency = business?.currency ?? "INR";
  const [q, setQ] = useState("");
  const [items, setItems] = useState<Customer[]>([]);
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState({ name: "", phone: "", taxId: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!visible || !business) return;
    let live = true;
    const t = setTimeout(() => {
      api
        .customers(business.id, { q, limit: 30 })
        .then((p) => live && setItems(p.items))
        .catch((e) => live && setError(errorMessage(e)));
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [visible, q, business]);

  const add = async () => {
    if (!business) return;
    setBusy(true);
    setError("");
    try {
      onPick(await api.createCustomer(business.id, { name: f.name.trim(), phone: f.phone, taxId: f.taxId }));
      setAdding(false);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose} presentationStyle="pageSheet">
      <View style={{ flex: 1, padding: space.lg, gap: space.md, backgroundColor: colors.bg }}>
        <Row style={{ justifyContent: "space-between" }}>
          <Text style={s.h2}>{adding ? "New customer" : "Customer"}</Text>
          <Button title="Close" variant="ghost" onPress={onClose} />
        </Row>
        {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
        {adding ? (
          <>
            <Field label="Name" value={f.name} onChangeText={(name) => setF({ ...f, name })} autoFocus />
            <Field label="Phone" value={f.phone} onChangeText={(phone) => setF({ ...f, phone })} keyboardType="phone-pad" />
            <Field
              label={business?.taxIdLabel || "Tax ID"}
              hint="Business customers: makes the invoice B2B"
              value={f.taxId}
              onChangeText={(taxId) => setF({ ...f, taxId })}
              autoCapitalize="characters"
            />
            <Row>
              <Button title="Back" variant="secondary" onPress={() => setAdding(false)} />
              <Button title="Add customer" onPress={add} disabled={!f.name.trim()} loading={busy} />
            </Row>
          </>
        ) : (
          <>
            <Field label="Search" placeholder="Name, phone or tax ID" value={q} onChangeText={setQ} autoFocus />
            <Button
              title="+ New customer"
              variant="secondary"
              onPress={() => {
                const isPhone = /^[+\d\s]+$/.test(q);
                setF({ name: isPhone ? "" : q, phone: isPhone ? q : "", taxId: "" });
                setAdding(true);
              }}
            />
            <FlatList
              data={items}
              keyExtractor={(c) => c.id}
              ListEmptyComponent={<Muted>No customers found.</Muted>}
              renderItem={({ item: c }) => (
                <Pressable onPress={() => onPick(c)} style={{ paddingVertical: space.md, borderBottomWidth: 1, borderColor: colors.border }}>
                  <Row style={{ justifyContent: "space-between" }}>
                    <View style={{ flexShrink: 1 }}>
                      <Text style={s.body}>{c.name}</Text>
                      <Muted>{[c.phone, c.taxId].filter(Boolean).join(" · ")}</Muted>
                    </View>
                    {c.balance > 0 ? <Badge text={`owes ${formatMoney(c.balance, currency)}`} tone="warning" /> : null}
                  </Row>
                </Pressable>
              )}
            />
          </>
        )}
      </View>
    </Modal>
  );
}

/** Credit left on a customer's account (0 when they have no credit account). */
export const creditLeft = (c: Pick<Customer, "creditLimit" | "balance">) => Math.max(0, c.creditLimit - c.balance);
