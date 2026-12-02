import { useMemo } from "react";
import { View } from "react-native";
import { qrMatrix } from "@pos/api-client";

/** A QR code drawn with views (no SVG library needed): UPI payment links, voucher codes, e-invoice QR. */
export function QrView({ text, size = 220 }: { text: string; size?: number }) {
  const m = useMemo(() => qrMatrix(text), [text]);
  const n = m.length + 8;
  const cell = size / n;
  return (
    <View style={{ width: size, height: size, backgroundColor: "#fff", padding: cell * 4 }} accessibilityLabel="QR code">
      {m.map((row, y) => (
        <View key={y} style={{ flexDirection: "row", height: cell }}>
          {row.map((d, x) => (
            <View key={x} style={{ width: cell, height: cell, backgroundColor: d ? "#000" : "#fff" }} />
          ))}
        </View>
      ))}
    </View>
  );
}
