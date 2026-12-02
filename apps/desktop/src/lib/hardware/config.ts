import { readJSON, writeJSON } from "../storage";

/**
 * Printers and devices of this till (per device, kept in local storage). Each job (receipt, kitchen ticket) goes to
 * an ESC/POS printer on the network (TCP 9100) or a system printer; "html" prints the HTML layout through the
 * system print dialog / default printer, which also works in the browser.
 */
export type PrinterTarget =
  | { kind: "html"; deviceName?: string }
  | { kind: "network"; host: string; port: number; width: 32 | 42 | 48 }
  | { kind: "system"; name: string; width: 32 | 42 | 48 };

export interface DeviceConfig {
  receipt: PrinterTarget;
  /** Kitchen printers by station name ("" = all stations). */
  kitchen: Record<string, PrinterTarget>;
  /** Open the cash drawer (wired to the receipt printer) after cash payments. */
  drawer: boolean;
  /** Show the cart on a second screen facing the customer. */
  customerDisplay: boolean;
  /** Read weights from a scale on a serial port (Electron or Chrome; Web Serial). */
  scale: { enabled: boolean; baudRate: number };
}

const KEY = "pos.devices";

export const defaultDeviceConfig: DeviceConfig = {
  receipt: { kind: "html" },
  kitchen: {},
  drawer: false,
  customerDisplay: false,
  scale: { enabled: false, baudRate: 9600 },
};

export function deviceConfig(): DeviceConfig {
  return { ...defaultDeviceConfig, ...readJSON<Partial<DeviceConfig>>(KEY, {}) };
}

export function saveDeviceConfig(c: DeviceConfig) {
  writeJSON(KEY, c);
}

/** The kitchen printer for a station: its own, else the "all stations" one, else the receipt printer. */
export function kitchenPrinter(c: DeviceConfig, station: string): PrinterTarget {
  return c.kitchen[station] ?? c.kitchen[""] ?? c.receipt;
}
