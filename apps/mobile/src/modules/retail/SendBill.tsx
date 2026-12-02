import { useState } from "react";
import { Alert, type StyleProp, type ViewStyle } from "react-native";
import { api } from "../../api";
import { showError } from "../../errors";
import { Prompt } from "../../Prompt";
import { useStore } from "../../session";
import { Button } from "../../ui";

/**
 * "Send bill" by WhatsApp/SMS (core sendReceipt). A sale with a customer goes to them; otherwise it asks for a phone
 * number. The customer asked for it, so no opt-in is needed.
 */
export function SendBillButton({
  refId,
  refNo,
  total,
  customerId,
  customerPhone,
  style,
}: {
  refId: string;
  refNo: string;
  total: number;
  customerId?: string | null;
  customerPhone?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const { store } = useStore();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);

  const send = async (phone?: string) => {
    setAsking(false);
    setBusy(true);
    try {
      const r = await api.sendReceipt(store.id, {
        ...(customerId ? { customerId } : {}),
        ...(phone ? { phone } : {}),
        refModule: "retail",
        refId,
        refNo,
        total,
        requested: true,
      });
      if (r.status === "sent") Alert.alert("Bill sent", `${refNo} sent to ${r.recipient} by ${r.channel === "sms" ? "SMS" : "WhatsApp"}.`);
      else if (r.status === "skipped") Alert.alert("Not sent", r.error || "Messages are off for this business, or there's no phone number.");
      else Alert.alert("Could not send the bill", r.error || "The message provider refused it.");
    } catch (e) {
      showError(e, "Could not send the bill");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button
        title="Send bill"
        variant="secondary"
        style={style}
        loading={busy}
        onPress={() => (customerId && customerPhone ? void send() : setAsking(true))}
      />
      <Prompt
        visible={asking}
        title="Send bill"
        message="The customer's mobile number, with the country code"
        initial={customerPhone ?? ""}
        keyboardType="default"
        onCancel={() => setAsking(false)}
        onSubmit={(t) => {
          const phone = t.trim();
          if (phone) void send(phone);
          else setAsking(false);
        }}
      />
    </>
  );
}
