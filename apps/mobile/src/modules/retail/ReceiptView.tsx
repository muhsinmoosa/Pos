import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Business } from "@pos/api-client";
import { docTitle, einvoiceQr, headerLines, lineNotes, noteLines, totalRows, type InvoiceDoc } from "./invoice";
import { invoiceFormat } from "./receipt";
import { QrView } from "../../QrView";
import { Badge, Row, s } from "../../ui";
import { colors, space } from "../../theme";

/** A receipt, tax invoice or credit note on screen (same content as the shared text/PDF). */
export function ReceiptView({ r, business }: { r: InvoiceDoc; business: Business | null }) {
  const f = invoiceFormat(r.seller.currency || business?.currency || "INR");
  const h = headerLines(r, f);
  // The signed QR is large (hundreds of modules drawn as views): drawn on request.
  const [showQr, setShowQr] = useState(false);
  const rule = <View style={{ height: 1, backgroundColor: colors.border }} />;
  return (
    <View style={[s.card, { gap: space.sm }]}>
      <Text style={[s.h2, { textAlign: "center" }]}>{h.seller[0]}</Text>
      {h.seller.slice(1).map((x, i) => (
        <Text key={i} style={[s.muted, { textAlign: "center" }]}>
          {x}
        </Text>
      ))}
      {rule}
      <Row style={{ justifyContent: "space-between" }}>
        <Text style={[s.body, { fontWeight: "700" }]}>
          {docTitle(r)} {r.number}
        </Text>
        {r.pending ? <Badge text="Pending sync" tone="warning" /> : null}
      </Row>
      {h.doc.slice(1).map((x, i) => (
        <Text key={i} style={s.muted}>
          {x}
        </Text>
      ))}
      {h.buyer.length ? (
        <>
          {rule}
          {h.buyer.map((x, i) => (
            <Text key={i} style={s.body}>
              {x}
            </Text>
          ))}
        </>
      ) : null}
      {rule}
      {r.lines.map((l, i) => (
        <Row key={i} style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
          <View style={{ flex: 1 }}>
            <Text style={s.body}>{l.name}</Text>
            {lineNotes(l, f).map((n, j) => (
              <Text key={j} style={s.muted}>
                {n}
              </Text>
            ))}
          </View>
          <Text style={s.body}>{f.money(l.total)}</Text>
        </Row>
      ))}
      {rule}
      {totalRows(r, f).map((row, i) => (
        <Row key={i} style={{ justifyContent: "space-between" }}>
          <Text style={[s.body, row.strong && { fontWeight: "800", fontSize: 20 }]}>{row.label}</Text>
          <Text style={[s.body, row.strong && { fontWeight: "800", fontSize: 20 }]}>{row.value}</Text>
        </Row>
      ))}
      {noteLines(r, f).map((x, i) => (
        <Text key={i} style={s.muted} selectable>
          {x}
        </Text>
      ))}
      {einvoiceQr(r) ? (
        showQr ? (
          <View style={{ alignItems: "center" }}>
            <QrView text={einvoiceQr(r)} size={260} />
          </View>
        ) : (
          <Pressable onPress={() => setShowQr(true)} hitSlop={6}>
            <Text style={{ color: colors.primary, fontWeight: "600" }}>Show e-invoice QR</Text>
          </Pressable>
        )
      ) : null}
      {r.pending ? (
        <Text style={[s.muted, { color: colors.warning }]}>
          Saved on this device. It will be sent automatically when the connection is back; totals are estimates until then.
        </Text>
      ) : null}
    </View>
  );
}
