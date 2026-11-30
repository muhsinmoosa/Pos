import { useEffect, useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { FolioInput, PaymentMethod } from "@pos/api-client";
import { formatMoney, parseMoney, toMoneyInput } from "../../format";
import { Button, Chips, Field, H2, Muted, s } from "../../ui";
import { space } from "../../theme";
import { METHODS, methodLabel } from "./util";

export type FolioKind = "charge" | "payment" | "refund";

/** Add a charge, take a payment or give a refund on a reservation's folio. */
export function FolioSheet({
  kind,
  currency,
  suggested,
  hint,
  onSubmit,
  onClose,
}: {
  kind: FolioKind | null;
  currency: string;
  /** Prefilled amount (minor units), e.g. what the guest owes. */
  suggested?: number;
  hint?: string;
  onSubmit: (e: FolioInput) => Promise<void>;
  onClose: () => void;
}) {
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<PaymentMethod>("cash");
  const [description, setDescription] = useState("");
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!kind) return;
    setAmount(suggested && suggested > 0 ? toMoneyInput(suggested, currency) : "");
    setMethod("cash");
    setDescription("");
    setReference("");
  }, [kind, suggested, currency]);

  if (!kind) return null;
  const minor = parseMoney(amount, currency);
  const valid = Number.isFinite(minor) && minor > 0 && (kind !== "charge" || description.trim().length > 0);
  const title = kind === "charge" ? "Add charge" : kind === "payment" ? "Take payment" : "Refund";

  const submit = async () => {
    setBusy(true);
    try {
      const e: FolioInput =
        kind === "charge"
          ? { kind: "charge", description: description.trim(), amount: minor }
          : { kind, method, amount: minor, reference: reference.trim() || undefined, description: description.trim() || undefined };
      await onSubmit(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible animationType="slide" onRequestClose={onClose} presentationStyle="pageSheet">
      <SafeAreaView style={s.sheet}>
        <View style={s.sheetHeader}>
          <H2>{title}</H2>
          <Button title="Close" variant="ghost" onPress={onClose} />
        </View>
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
          <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
            {hint ? <Muted>{hint}</Muted> : null}
            {kind === "charge" ? (
              <Field label="What for" value={description} onChangeText={setDescription} placeholder="Minibar, laundry, dinner…" autoFocus />
            ) : (
              <>
                <Text style={s.label}>Method</Text>
                <Chips options={METHODS} value={method} onChange={setMethod} labels={methodLabel} />
              </>
            )}
            <Field
              label={`Amount (${currency})${kind === "charge" ? ", tax included" : ""}`}
              value={amount}
              onChangeText={setAmount}
              keyboardType="decimal-pad"
              autoFocus={kind !== "charge"}
              selectTextOnFocus
              style={{ fontSize: 24 }}
            />
            {kind !== "charge" ? (
              <Field label="Reference (optional)" value={reference} onChangeText={setReference} placeholder="Card slip, UPI ref…" />
            ) : null}
            <Button
              title={valid ? `${title} · ${formatMoney(minor, currency)}` : title}
              big
              onPress={submit}
              loading={busy}
              disabled={!valid}
              style={{ marginTop: space.md }}
            />
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}
