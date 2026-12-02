// ESC/POS byte streams for thermal receipt and kitchen printers (Epson TM, and the many compatible 58/80 mm
// printers). Pure: builds bytes, sends nothing. Text is printed in the printer's default code page, so characters
// outside ASCII are transliterated (₹ → Rs, € → EUR…); QR codes use the printer's own QR command (GS ( k).

const ESC = 0x1b;
const GS = 0x1d;

const translit: Record<string, string> = {
  "₹": "Rs", "€": "EUR", "£": "GBP", "¥": "JPY", "₩": "KRW", "₦": "NGN", "₱": "PHP", "৳": "Tk", "₨": "Rs", "﷼": "SAR",
  "−": "-", "–": "-", "—": "-", "×": "x", "·": ".", "…": "...", "‘": "'", "’": "'", "“": '"', "”": '"',
  "\u00a0": " ", "\u202f": " ",
};

/** Printable ASCII for the printer: known symbols spelled out, accents dropped, the rest as "?". */
export function asciiText(s: string): string {
  let out = "";
  for (const ch of s.normalize("NFKD")) {
    const c = ch.codePointAt(0)!;
    if (c === 10 || (c >= 32 && c < 127)) out += ch;
    else if (translit[ch]) out += translit[ch];
    else if (c >= 0x300 && c < 0x370) continue; // combining accents
    else out += "?";
  }
  return out;
}

export class EscPos {
  private bytes: number[] = [];
  constructor(readonly width = 48) {
    this.raw(ESC, 0x40); // initialise
  }
  raw(...b: number[]) {
    this.bytes.push(...b);
    return this;
  }
  text(s: string) {
    for (const ch of asciiText(s)) this.bytes.push(ch.charCodeAt(0));
    return this;
  }
  line(s = "") {
    return this.text(s).raw(0x0a);
  }
  align(a: "left" | "center" | "right") {
    return this.raw(ESC, 0x61, a === "left" ? 0 : a === "center" ? 1 : 2);
  }
  bold(on: boolean) {
    return this.raw(ESC, 0x45, on ? 1 : 0);
  }
  /** Character size multiplier, 1–8 each way. */
  size(w: number, h = w) {
    return this.raw(GS, 0x21, ((Math.max(1, Math.min(8, w)) - 1) << 4) | (Math.max(1, Math.min(8, h)) - 1));
  }
  /** left … right on one line (left is cut to fit), at the given character size multiplier. */
  pair(left: string, right: string, mult = 1) {
    const w = Math.floor(this.width / mult);
    const r = asciiText(right);
    const l = asciiText(left).slice(0, Math.max(0, w - r.length - 1));
    return this.line(l + " ".repeat(Math.max(1, w - l.length - r.length)) + r);
  }
  /** Long text wrapped at word boundaries. */
  wrap(s: string, indent = "") {
    const words = asciiText(s).split(/\s+/);
    let cur = "";
    for (const w of words) {
      if (cur && (cur + " " + w).length > this.width) {
        this.line(cur);
        cur = indent + w;
      } else cur = cur ? cur + " " + w : w;
    }
    if (cur) this.line(cur);
    return this;
  }
  rule(ch = "-") {
    return this.line(ch.repeat(this.width));
  }
  feed(n = 1) {
    return this.raw(ESC, 0x64, n);
  }
  /** QR code printed by the printer (model 2, error correction M). */
  qr(data: string, moduleSize = 6) {
    const d = Array.from(new TextEncoder().encode(data));
    const len = d.length + 3;
    this.raw(GS, 0x28, 0x6b, 4, 0, 0x31, 0x41, 0x32, 0); // model 2
    this.raw(GS, 0x28, 0x6b, 3, 0, 0x31, 0x43, Math.max(1, Math.min(16, moduleSize)));
    this.raw(GS, 0x28, 0x6b, 3, 0, 0x31, 0x45, 0x31); // error correction M
    this.raw(GS, 0x28, 0x6b, len & 0xff, len >> 8, 0x31, 0x50, 0x30, ...d);
    return this.raw(GS, 0x28, 0x6b, 3, 0, 0x31, 0x51, 0x30);
  }
  /** Feed and partial cut. */
  cut() {
    return this.raw(GS, 0x56, 66, 3);
  }
  /** Opens a cash drawer wired to the printer (pin 2, 50 ms on / 500 ms off). */
  kick() {
    return this.raw(ESC, 0x70, 0, 25, 250);
  }
  build(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

/** The pulse that opens a cash drawer, on its own. */
export const drawerKick = () => new EscPos().kick().build();

/** A plain document to print: shared by receipts, bills, Z reports and kitchen tickets. */
export interface PrintDoc {
  /** Big centred lines at the top (store name, "KOT #12"). */
  title: string[];
  /** Small centred lines under the title (address, tax ID, licence). */
  header?: string[];
  /** label … value rows (bill no, date, table). */
  meta?: [string, string][];
  /** Items: name and amount, with an optional detail line under it (qty × price, note). */
  lines: { name: string; amount?: string; detail?: string; big?: boolean }[];
  /** label … value rows after the items; bold ones (TOTAL) are printed larger. */
  totals?: { label: string; value: string; bold?: boolean }[];
  footer?: string[];
  /** Printed as a QR code at the bottom (UPI link, e-invoice QR). */
  qr?: string;
  /** Kick the cash drawer after printing. */
  openDrawer?: boolean;
}

export function escposDoc(doc: PrintDoc, width = 48): Uint8Array {
  const p = new EscPos(width);
  p.align("center").bold(true).size(2);
  for (const t of doc.title) p.line(t.slice(0, Math.floor(width / 2)));
  p.size(1).bold(false);
  for (const h of doc.header ?? []) p.wrap(h);
  p.align("left");
  if (doc.meta?.length) {
    p.rule();
    for (const [k, v] of doc.meta) p.pair(k, v);
  }
  p.rule();
  for (const l of doc.lines) {
    if (l.big) p.size(1, 2).bold(true);
    if (l.amount !== undefined) p.pair(l.name, l.amount);
    else p.wrap(l.name, "  ");
    if (l.big) p.size(1).bold(false);
    if (l.detail) p.wrap("  " + l.detail, "  ");
  }
  if (doc.totals?.length) {
    p.rule();
    for (const t of doc.totals) {
      if (t.bold) p.bold(true).size(1, 2);
      p.pair(t.label, t.value);
      if (t.bold) p.bold(false).size(1);
    }
  }
  if (doc.footer?.length) {
    p.rule().align("center");
    for (const f of doc.footer) p.wrap(f);
    p.align("left");
  }
  if (doc.qr) p.feed(1).align("center").qr(doc.qr).align("left");
  p.feed(3).cut();
  if (doc.openDrawer) p.kick();
  return p.build();
}
