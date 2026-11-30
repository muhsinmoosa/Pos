import { Text, View } from "react-native";
import type { Business, Store } from "@pos/api-client";
import { formatDateTime, formatMoney, formatQty } from "../../format";
import { paymentLabel, type ReceiptData } from "./receipt";
import { Badge, Row, s } from "../../ui";
import { colors, space } from "../../theme";

export function ReceiptView({ r, store, business }: { r: ReceiptData; store: Store; business: Business | null }) {
  const m = (n: number) => formatMoney(n, business?.currency ?? "INR");
  const kv = (k: string, v: string, bold = false) => (
    <Row style={{ justifyContent: "space-between" }}>
      <Text style={[s.body, bold && { fontWeight: "800", fontSize: 20 }]}>{k}</Text>
      <Text style={[s.body, bold && { fontWeight: "800", fontSize: 20 }]}>{v}</Text>
    </Row>
  );
  return (
    <View style={[s.card, { gap: space.sm }]}>
      <Text style={[s.h2, { textAlign: "center" }]}>{business?.name ?? store.name}</Text>
      <Text style={[s.muted, { textAlign: "center" }]}>
        {store.name}
        {store.address ? ` · ${store.address}` : ""}
      </Text>
      <Row style={{ justifyContent: "space-between" }}>
        <Text style={s.body}>{r.receiptNo}</Text>
        {r.pending ? <Badge text="Pending sync" tone="warning" /> : null}
      </Row>
      <Text style={s.muted}>
        {formatDateTime(r.occurredAt)}
        {r.cashierName ? ` · ${r.cashierName}` : ""}
      </Text>
      <View style={{ height: 1, backgroundColor: colors.border }} />
      {r.lines.map((l, i) => (
        <Row key={i} style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
          <View style={{ flex: 1 }}>
            <Text style={s.body}>{l.name}</Text>
            <Text style={s.muted}>
              {formatQty(l.quantity, l.unit)} × {m(l.unitPrice)}
              {l.discount ? ` − ${m(l.discount)}` : ""}
            </Text>
          </View>
          <Text style={s.body}>{m(l.total)}</Text>
        </Row>
      ))}
      <View style={{ height: 1, backgroundColor: colors.border }} />
      {kv("Subtotal", m(r.subtotal))}
      {r.discount ? kv("Discount", `−${m(r.discount)}`) : null}
      {kv(business?.pricesIncludeTax ? "Tax (included)" : "Tax", m(r.tax))}
      {kv("Total", m(r.total), true)}
      {r.payments.map((p, i) => (
        <View key={i}>{kv(paymentLabel(p.method), m(p.amount))}</View>
      ))}
      {r.change ? kv("Change", m(r.change)) : null}
      {r.refunded ? kv("Refunded", m(r.refunded)) : null}
      {r.pending ? (
        <Text style={[s.muted, { color: colors.warning }]}>
          Saved on this device. It will be sent automatically when the connection is back; totals are estimates until then.
        </Text>
      ) : null}
    </View>
  );
}
