import { qrSvg } from "@pos/api-client";
import { useMemo } from "react";

/** A QR code drawn from text (UPI links, e-invoice QR, voucher codes). */
export function QrCode({ text, size = 200, label }: { text: string; size?: number; label?: string }) {
  const src = useMemo(() => "data:image/svg+xml;charset=utf-8," + encodeURIComponent(qrSvg(text)), [text]);
  return <img src={src} width={size} height={size} alt={label ?? "QR code"} className="qr" />;
}
