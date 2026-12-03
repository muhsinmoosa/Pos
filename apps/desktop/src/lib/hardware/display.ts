/**
 * The customer-facing display: a second window (on a second screen when there is one) showing the cart. The till
 * calls showOnCustomerDisplay with what the customer should see; in the desktop app the main process forwards it to
 * the display window, in a browser a BroadcastChannel does.
 */
export interface DisplayState {
  storeName: string;
  currency: string;
  lines: { name: string; qty: string; total: number }[];
  total: number;
  /** "Thank you", "Please pay ₹118" … */
  message?: string;
  /** A QR code to scan (dynamic UPI). */
  qr?: string;
  /** Or a ready-made QR picture (data: URI) from a UPI provider. */
  qrImage?: string;
}

const CHANNEL = "pos-customer-display";
let channel: BroadcastChannel | null = null;
let popup: Window | null = null;

export async function openCustomerDisplay() {
  if (window.pos?.openCustomerDisplay) return window.pos.openCustomerDisplay();
  if (!popup || popup.closed) popup = window.open("#/customer-display", "pos-customer-display", "popup,width=1024,height=600");
}

export async function closeCustomerDisplay() {
  if (window.pos?.closeCustomerDisplay) return window.pos.closeCustomerDisplay();
  popup?.close();
  popup = null;
}

export function showOnCustomerDisplay(s: DisplayState | null) {
  if (window.pos?.updateCustomerDisplay) {
    void window.pos.updateCustomerDisplay(s);
    return;
  }
  channel ??= typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(CHANNEL) : null;
  channel?.postMessage(s);
}

/** For the display window: calls back with each new state. */
export function onCustomerDisplay(cb: (s: DisplayState | null) => void): () => void {
  if (window.pos?.onCustomerDisplay) return window.pos.onCustomerDisplay((s) => cb(s as DisplayState | null));
  const ch = new BroadcastChannel(CHANNEL);
  ch.onmessage = (e) => cb(e.data as DisplayState | null);
  return () => ch.close();
}
