import { printHtml } from "../receipt";
import { deviceConfig, kitchenPrinter, type PrinterTarget } from "./config";
import { drawerKick, escposDoc, type PrintDoc } from "./escpos";

/**
 * Printing for every module. Give a PrintDoc (and the HTML layout as the fallback): ESC/POS printers get bytes,
 * "html" targets (and the browser) print the HTML. Modules call printReceiptDoc / printKitchenDoc / openDrawer and
 * never need to know which printer the till has.
 */

/** Sends raw ESC/POS bytes to a printer through the desktop app. */
export async function sendRaw(target: PrinterTarget, data: Uint8Array): Promise<void> {
  if (target.kind === "html") throw new Error("This printer prints HTML, not ESC/POS");
  if (!window.pos?.printRaw) throw new Error("Direct printing needs the desktop app");
  const res = await window.pos.printRaw(target, Array.from(data));
  if (!res.ok) throw new Error(res.error || "Printing failed");
}

async function printTo(target: PrinterTarget, doc: PrintDoc, html: string | (() => string)) {
  if (target.kind === "html" || !window.pos?.printRaw) {
    await printHtml(typeof html === "function" ? html() : html, { silent: true });
    if (doc.openDrawer) await openDrawer().catch(() => undefined);
    return;
  }
  await sendRaw(target, escposDoc(doc, target.width));
}

/** Prints a customer receipt or bill on the receipt printer; opens the drawer when asked and configured. */
export async function printReceiptDoc(doc: PrintDoc, html: string | (() => string), opts?: { cash?: boolean }) {
  const c = deviceConfig();
  await printTo(c.receipt, { ...doc, openDrawer: !!opts?.cash && c.drawer }, html);
}

/** Prints a kitchen ticket (KOT) on the station's printer. */
export async function printKitchenDoc(station: string, doc: PrintDoc, html: string | (() => string)) {
  await printTo(kitchenPrinter(deviceConfig(), station), doc, html);
}

/** Opens the cash drawer wired to the receipt printer (needs an ESC/POS receipt printer). */
export async function openDrawer() {
  const c = deviceConfig();
  if (c.receipt.kind === "html") throw new Error("The cash drawer opens through an ESC/POS receipt printer");
  await sendRaw(c.receipt, drawerKick());
}

/** A short test page for a printer. */
export async function testPrint(target: PrinterTarget) {
  const doc: PrintDoc = {
    title: ["Test print"],
    header: [new Date().toLocaleString()],
    lines: [
      { name: "Left text", amount: "Right" },
      { name: "A long item name that wraps on narrow paper", amount: "123.45" },
    ],
    totals: [{ label: "TOTAL", value: "123.45", bold: true }],
    footer: ["If you can read this, the printer works."],
    qr: "https://example.com/pos-test",
  };
  const html = `<!doctype html><html><body style="font:14px monospace;width:72mm"><h3>Test print</h3><p>${new Date().toLocaleString()}</p><p>If you can read this, the printer works.</p></body></html>`;
  await printTo(target, doc, html);
}
