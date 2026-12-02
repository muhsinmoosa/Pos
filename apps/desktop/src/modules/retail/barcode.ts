// Barcode encoders for printed labels: EAN-13 for 12–13 digit codes (check digit computed or verified), Code 128
// (set B) for everything else. Pure functions: a code always gives the same bars, so labels can be tested by value.

/** A barcode as a row of modules: "1" = bar, "0" = space (quiet zones not included). */
export interface Bars {
  symbology: "ean13" | "code128";
  /** The text printed under the bars (EAN-13: all 13 digits). */
  text: string;
  modules: string;
}

/** The EAN-13 / UPC check digit of the first 12 digits. */
export function ean13CheckDigit(d12: string): number {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(d12[i]) * (i % 2 === 1 ? 3 : 1);
  return (10 - (sum % 10)) % 10;
}

export const isValidEan13 = (c: string) => /^\d{13}$/.test(c) && ean13CheckDigit(c) === Number(c[12]);

const EAN_L = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
const EAN_G = ["0100111", "0110011", "0011011", "0100001", "0011101", "0111001", "0000101", "0010001", "0001001", "0010111"];
const EAN_R = ["1110010", "1100110", "1101100", "1000010", "1011100", "1001110", "1010000", "1000100", "1001000", "1110100"];
/** Which left digits use the G set, by the first digit. */
const EAN_PARITY = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];

/** 12 digits (check digit added) or 13 valid digits → 95 modules; null otherwise. */
export function encodeEan13(code: string): Bars | null {
  let c = code.trim();
  if (/^\d{12}$/.test(c)) c += String(ean13CheckDigit(c));
  if (!isValidEan13(c)) return null;
  const parity = EAN_PARITY[Number(c[0])];
  let m = "101";
  for (let i = 1; i <= 6; i++) m += (parity[i - 1] === "L" ? EAN_L : EAN_G)[Number(c[i])];
  m += "01010";
  for (let i = 7; i <= 12; i++) m += EAN_R[Number(c[i])];
  m += "101";
  return { symbology: "ean13", text: c, modules: m };
}

/** Code 128 symbols 0–106 as bar/space widths (bar first). 103–105 start A/B/C, 106 stop. */
const C128 = [
  "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213",
  "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132",
  "221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212", "322112", "322211",
  "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313",
  "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331",
  "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111",
  "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214",
  "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111",
  "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141",
  "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141",
  "114131", "311141", "411131", "211412", "211214", "211232", "2331112",
];
const START_B = 104;
const STOP = 106;

const widthsToModules = (w: string) => {
  let out = "";
  for (let i = 0; i < w.length; i++) out += (i % 2 === 0 ? "1" : "0").repeat(Number(w[i]));
  return out;
};

/** Code 128 set B (printable ASCII 32–126); null when the text has other characters or is empty. */
export function encodeCode128(text: string): Bars | null {
  if (!text || !/^[\x20-\x7e]+$/.test(text)) return null;
  const values = [...text].map((ch) => ch.charCodeAt(0) - 32);
  let check = START_B;
  values.forEach((v, i) => (check += v * (i + 1)));
  const symbols = [START_B, ...values, check % 103, STOP];
  return { symbology: "code128", text, modules: symbols.map((s) => widthsToModules(C128[s])).join("") };
}

/** EAN-13 when the code is 12–13 digits with a right check digit, else Code 128. */
export function encodeBarcode(code: string): Bars | null {
  const c = code.trim();
  return (/^\d{12,13}$/.test(c) && encodeEan13(c)) || encodeCode128(c);
}

/**
 * Inline SVG of the bars, sized in mm so a printed label is exact. Quiet zones (EAN 11/7 modules, Code 128 10) are
 * part of the width. The text under the bars is left to the label's HTML.
 */
export function barcodeSvg(b: Bars, opts: { moduleMm: number; heightMm: number }): string {
  const quietL = b.symbology === "ean13" ? 11 : 10;
  const quietR = b.symbology === "ean13" ? 7 : 10;
  const total = quietL + b.modules.length + quietR;
  let rects = "";
  for (let i = 0; i < b.modules.length; ) {
    if (b.modules[i] !== "1") {
      i++;
      continue;
    }
    let j = i;
    while (b.modules[j] === "1") j++;
    rects += `<rect x="${quietL + i}" y="0" width="${j - i}" height="1"/>`;
    i = j;
  }
  const w = +(total * opts.moduleMm).toFixed(3);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${opts.heightMm}mm" ` +
    `viewBox="0 0 ${total} 1" preserveAspectRatio="none" shape-rendering="crispEdges">${rects}</svg>`
  );
}

/** Module width that fits the bars (with quiet zones) into a width, never below a readable 0.19 mm. */
export function fitModuleMm(b: Bars, widthMm: number): number {
  const total = b.modules.length + (b.symbology === "ean13" ? 18 : 20);
  return Math.max(0.19, Math.min(0.5, widthMm / total));
}
