import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { encodePowerShell, installedPrinter, printWindows, windowsCommand, type Command } from "./winprint";

const decode = (b64: string) => Buffer.from(b64, "base64").toString("utf16le");

test("the command carries the printer and file only in its environment", () => {
  const name = `EPSON TM-T82 "Receipt"; & del C:\\*`;
  const cmd = windowsCommand(name, "C:\\Temp\\pos-raw-1\\print.bin", { SystemRoot: "C:\\Windows", PATH: "C:\\x" });
  assert.equal(cmd.file, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.deepEqual(cmd.args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
  assert.equal(cmd.args.length, 6);
  assert.ok(cmd.args.every((a) => !a.includes("EPSON") && !a.includes("print.bin")));
  assert.equal(cmd.env.POS_RAW_PRINTER, name);
  assert.equal(cmd.env.POS_RAW_FILE, "C:\\Temp\\pos-raw-1\\print.bin");
  assert.equal(cmd.env.PATH, "C:\\x");
  const script = decode(cmd.args[5]);
  for (const s of ["OpenPrinterW", "StartDocPrinterW", "WritePrinter", '"RAW"', "$env:POS_RAW_PRINTER", "$env:POS_RAW_FILE", "exit 1"]) {
    assert.ok(script.includes(s), s);
  }
  assert.ok(!script.includes(name));
  // The here-string's closing '@ must start its line for PowerShell to parse it.
  assert.match(script, /\n'@\n/);
  assert.ok(cmd.args.join(" ").length < 32000, "fits a Windows command line");
});

test("encodePowerShell is base64 of UTF-16LE", () => {
  assert.equal(encodePowerShell("ab"), Buffer.from([0x61, 0, 0x62, 0]).toString("base64"));
});

test("only installed printers are used", () => {
  const list = ["EPSON TM-T82", "Microsoft Print to PDF"];
  assert.equal(installedPrinter("EPSON TM-T82", list), "EPSON TM-T82");
  assert.equal(installedPrinter("epson tm-t82", list), "EPSON TM-T82");
  assert.equal(installedPrinter("\\\\server\\EPSON", list), null);
});

test("printWindows writes the bytes to a temp file, runs once and cleans up", async () => {
  const seen: { cmd: Command; data: Buffer; existed: boolean }[] = [];
  const { readFile } = await import("node:fs/promises");
  await printWindows("EPSON TM-T82", Buffer.from([0x1b, 0x40, 0x41]), async () => ["EPSON TM-T82"], async (cmd) => {
    seen.push({ cmd, data: await readFile(cmd.env.POS_RAW_FILE), existed: existsSync(cmd.env.POS_RAW_FILE) });
  });
  assert.equal(seen.length, 1);
  assert.deepEqual([...seen[0].data], [0x1b, 0x40, 0x41]);
  assert.ok(!existsSync(seen[0].cmd.env.POS_RAW_FILE), "temp file removed");

  let ran = false;
  await assert.rejects(
    printWindows("Not there", Buffer.from([1]), async () => ["EPSON TM-T82"], async () => void (ran = true)),
    /No printer called "Not there"/,
  );
  assert.equal(ran, false);

  let file = "";
  await assert.rejects(
    printWindows("EPSON TM-T82", Buffer.from([1]), async () => ["EPSON TM-T82"], async (cmd) => {
      file = cmd.env.POS_RAW_FILE;
      throw new Error("OpenPrinter: access denied");
    }),
    /access denied/,
  );
  assert.ok(file && !existsSync(file), "temp file removed after a failure");
});
