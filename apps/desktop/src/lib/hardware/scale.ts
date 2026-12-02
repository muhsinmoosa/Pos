/**
 * Live weight from a retail scale on a serial (or USB-serial) port, through Web Serial: Chromium in Electron and
 * Chrome on the web have it, so there is no native module to build. Most counter scales send their reading
 * continuously or on request as a line of text ("ST,GS,+  1.234kg", "   0.750 kg"); parseWeight reads those.
 * The desktop app picks the port the user chose (main.ts handles select-serial-port).
 */

interface SerialPortLike {
  open(o: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
}
interface SerialLike {
  requestPort(): Promise<SerialPortLike>;
  getPorts(): Promise<SerialPortLike[]>;
}

const serial = () => (navigator as unknown as { serial?: SerialLike }).serial;

export const scaleSupported = () => !!serial();

export interface Weight {
  /** Thousandths of a kilogram (grams). */
  grams: number;
  /** The scale says the reading is stable. */
  stable: boolean;
}

/** Reads one line of scale output: "ST,GS,+  1.234kg" → 1234 g stable; "US,GS,+0.500 kg" → 500 g unstable. */
export function parseWeight(line: string): Weight | null {
  const m = line.match(/([+-]?\s*\d+(?:[.,]\d+)?)\s*(kg|g|lb|oz)?/i);
  if (!m) return null;
  const n = Number(m[1].replace(/\s/g, "").replace(",", "."));
  if (!Number.isFinite(n)) return null;
  const unit = (m[2] ?? "kg").toLowerCase();
  const grams = unit === "g" ? n : unit === "lb" ? n * 453.59237 : unit === "oz" ? n * 28.349523125 : n * 1000;
  return { grams: Math.round(grams), stable: !/^\s*US/i.test(line) };
}

/** Connects to the scale (asks for the port the first time) and calls back with every reading until stopped. */
export async function watchScale(baudRate: number, onWeight: (w: Weight) => void): Promise<() => Promise<void>> {
  const s = serial();
  if (!s) throw new Error("This app can't reach serial ports here");
  const port = (await s.getPorts())[0] ?? (await s.requestPort());
  await port.open({ baudRate });
  const reader = port.readable!.getReader();
  let stopped = false;
  void (async () => {
    const dec = new TextDecoder();
    let buf = "";
    try {
      while (!stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split(/[\r\n]+/);
        buf = parts.pop() ?? "";
        for (const p of parts) {
          const w = parseWeight(p);
          if (w) onWeight(w);
        }
      }
    } catch {
      // port closed or unplugged
    }
  })();
  return async () => {
    stopped = true;
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    await port.close().catch(() => undefined);
  };
}
