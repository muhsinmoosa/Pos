import { useEffect, useState } from "react";
import { QrCode } from "../components/QrCode";
import { money } from "../lib/format";
import { onCustomerDisplay, type DisplayState } from "../lib/hardware/display";

/** The screen facing the customer (its own window, no sign-in): the cart, the total, a QR to pay. */
export function CustomerDisplayPage() {
  const [s, setS] = useState<DisplayState | null>(null);
  useEffect(() => onCustomerDisplay(setS), []);
  if (!s) {
    return (
      <div className="cdisplay idle">
        <div className="brand-mark">POS</div>
        <p>Welcome!</p>
      </div>
    );
  }
  return (
    <div className="cdisplay">
      <header>{s.storeName}</header>
      <div className="cdisplay-body">
        <table>
          <tbody>
            {s.lines.slice(-12).map((l, i) => (
              <tr key={i}>
                <td>{l.name}</td>
                <td className="num">{l.qty}</td>
                <td className="num">{money(l.total, s.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {s.qrImage && (
          <div className="cdisplay-qr">
            <img src={s.qrImage} alt="Scan to pay" style={{ maxWidth: 320, maxHeight: 320 }} />
          </div>
        )}
        {s.qr && !s.qrImage && (
          <div className="cdisplay-qr">
            <QrCode text={s.qr} size={260} label="Scan to pay" />
          </div>
        )}
      </div>
      <footer>
        <span>{s.message ?? "Total"}</span>
        <strong>{money(s.total, s.currency)}</strong>
      </footer>
    </div>
  );
}
