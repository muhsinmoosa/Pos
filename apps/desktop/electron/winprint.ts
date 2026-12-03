import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Raw ESC/POS printing to a Windows printer without a native module: PowerShell compiles a few lines of C# that call
 * the spooler's winspool.drv API (OpenPrinter, StartDocPrinter with data type RAW, WritePrinter), so the bytes reach
 * the printer untouched by its driver. The bytes go through a temp file; the printer name and the file path reach
 * the script as environment variables, never inside the command text, so nothing is interpolated into a shell.
 *
 * Not run on Windows in CI (there is no Windows runner); the tests check the command and the checks around it.
 */

// Here-strings (@' … '@) must start their closing line, so this text keeps its own indentation.
const SCRIPT = `$ErrorActionPreference = 'Stop'
try {
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
public static class PosRawPrinter {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public class DOCINFO {
    [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;
  }
  [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool OpenPrinter(string name, out IntPtr handle, IntPtr defaults);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool ClosePrinter(IntPtr handle);
  [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern int StartDocPrinter(IntPtr handle, int level, [In] DOCINFO info);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool EndDocPrinter(IntPtr handle);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool StartPagePrinter(IntPtr handle);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool EndPagePrinter(IntPtr handle);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool WritePrinter(IntPtr handle, byte[] data, int count, out int written);
  static Exception Fail(string what) { return new Win32Exception(Marshal.GetLastWin32Error(), what); }
  public static void Send(string printer, string file) {
    byte[] data = File.ReadAllBytes(file);
    IntPtr h;
    if (!OpenPrinter(printer, out h, IntPtr.Zero)) throw Fail("OpenPrinter");
    try {
      DOCINFO info = new DOCINFO();
      info.pDocName = "POS receipt";
      info.pDataType = "RAW";
      if (StartDocPrinter(h, 1, info) == 0) throw Fail("StartDocPrinter");
      try {
        if (!StartPagePrinter(h)) throw Fail("StartPagePrinter");
        int written;
        bool ok = WritePrinter(h, data, data.Length, out written);
        EndPagePrinter(h);
        if (!ok) throw Fail("WritePrinter");
        if (written != data.Length) throw new IOException("The printer took " + written + " of " + data.Length + " bytes");
      } finally {
        EndDocPrinter(h);
      }
    } finally {
      ClosePrinter(h);
    }
  }
}
'@
[PosRawPrinter]::Send($env:POS_RAW_PRINTER, $env:POS_RAW_FILE)
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;

/** PowerShell's -EncodedCommand takes the script as base64 of its UTF-16LE text. */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

export interface Command {
  file: string;
  args: string[];
  env: Record<string, string>;
}

/** The PowerShell call that sends file's bytes to printer. Only env carries the two values. */
export function windowsCommand(printer: string, file: string, baseEnv: NodeJS.ProcessEnv = process.env): Command {
  const root = baseEnv.SystemRoot || baseEnv.SYSTEMROOT || "C:\\Windows";
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) if (v !== undefined) env[k] = v;
  env.POS_RAW_PRINTER = printer;
  env.POS_RAW_FILE = file;
  return {
    file: path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodePowerShell(SCRIPT)],
    env,
  };
}

/** Picks the installed printer whose name matches exactly (Windows printer names are case-insensitive). */
export function installedPrinter(name: string, installed: string[]): string | null {
  return installed.find((p) => p === name) ?? installed.find((p) => p.toLowerCase() === name.toLowerCase()) ?? null;
}

export type Runner = (cmd: Command) => Promise<void>;

const run: Runner = (cmd) =>
  new Promise((resolve, reject) => {
    execFile(cmd.file, cmd.args, { env: cmd.env, timeout: 30000, windowsHide: true }, (err, _out, stderr) =>
      err ? reject(new Error(stderr?.toString().trim() || err.message)) : resolve(),
    );
  });

/**
 * Sends bytes to an installed Windows printer. installed lists the printers' names (Electron's getPrintersAsync);
 * a name that isn't installed is refused before anything runs.
 */
export async function printWindows(
  name: string,
  data: Buffer,
  installed: () => Promise<string[]>,
  runner: Runner = run,
): Promise<void> {
  const printer = installedPrinter(name, await installed());
  if (!printer) throw new Error(`No printer called "${name}" is installed on this computer`);
  const dir = await mkdtemp(path.join(os.tmpdir(), "pos-raw-"));
  const file = path.join(dir, "print.bin");
  try {
    await writeFile(file, data);
    await runner(windowsCommand(printer, file));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
