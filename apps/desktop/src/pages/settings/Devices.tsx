import type { Business } from "@pos/api-client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ErrorBanner } from "../../components/Notices";
import { api, errorMessage } from "../../lib/api";
import { deviceConfig, saveDeviceConfig, type DeviceConfig, type PrinterTarget } from "../../lib/hardware/config";
import { closeCustomerDisplay, openCustomerDisplay } from "../../lib/hardware/display";
import { openDrawer, testPrint } from "../../lib/hardware/print";
import { scaleSupported, watchScale, type Weight } from "../../lib/hardware/scale";

/** Printers, cash drawer, customer display and scale of this device (saved on this computer only). */
export function DevicesTab() {
  const [c, setC] = useState<DeviceConfig>(deviceConfig);
  const [msg, setMsg] = useState("");
  const printers = useQuery({ queryKey: ["printers"], queryFn: () => window.pos?.listPrinters() ?? Promise.resolve([]), enabled: !!window.pos });
  const update = (x: DeviceConfig) => {
    setC(x);
    saveDeviceConfig(x);
  };
  const run = (f: () => Promise<unknown>, ok: string) => f().then(() => setMsg(ok), (e) => setMsg(errorMessage(e)));
  const stations = Object.keys(c.kitchen).filter((k) => k !== "");
  return (
    <div className="grid2 top">
      <section className="panel">
        <h2>Receipt printer</h2>
        <PrinterPicker value={c.receipt} printers={printers.data ?? []} onChange={(receipt) => update({ ...c, receipt })} />
        <div className="row">
          <button onClick={() => run(() => testPrint(c.receipt), "Test page sent.")}>Test print</button>
          <label className="check">
            <input type="checkbox" checked={c.drawer} onChange={(e) => update({ ...c, drawer: e.target.checked })} /> Open the cash drawer after cash payments
          </label>
          <button onClick={() => run(openDrawer, "Drawer opened.")} disabled={c.receipt.kind === "html"}>
            Open drawer
          </button>
        </div>
        <h2>Kitchen printers</h2>
        <p className="muted small">Kitchen tickets (KOT) go to their station's printer, else to “All stations”, else to the receipt printer.</p>
        {["", ...stations].map((st) => (
          <div key={st || "all"} className="store-tax">
            <div className="row between">
              <strong>{st || "All stations"}</strong>
              {c.kitchen[st] ? (
                <button className="small" onClick={() => update({ ...c, kitchen: Object.fromEntries(Object.entries(c.kitchen).filter(([k]) => k !== st)) })}>
                  Remove
                </button>
              ) : (
                <button className="small" onClick={() => update({ ...c, kitchen: { ...c.kitchen, [st]: { kind: "network", host: "", port: 9100, width: 48 } } })}>
                  Add printer
                </button>
              )}
            </div>
            {c.kitchen[st] && (
              <>
                <PrinterPicker value={c.kitchen[st]} printers={printers.data ?? []} onChange={(p) => update({ ...c, kitchen: { ...c.kitchen, [st]: p } })} />
                <button className="small" onClick={() => run(() => testPrint(c.kitchen[st]), "Test page sent.")}>
                  Test print
                </button>
              </>
            )}
          </div>
        ))}
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            const name = String(new FormData(e.currentTarget).get("station") ?? "").trim();
            if (name) update({ ...c, kitchen: { ...c.kitchen, [name]: { kind: "network", host: "", port: 9100, width: 48 } } });
            e.currentTarget.reset();
          }}
        >
          <input name="station" placeholder="Station (e.g. Tandoor, Bar)" />
          <button className="small">Add station printer</button>
        </form>
        {msg && <div className="banner">{msg}</div>}
      </section>
      <section className="panel">
        <h2>Customer display</h2>
        <label className="check">
          <input type="checkbox" checked={c.customerDisplay} onChange={(e) => update({ ...c, customerDisplay: e.target.checked })} /> Show the cart to the customer on a second
          screen
        </label>
        <div className="row">
          <button onClick={() => void openCustomerDisplay()}>Open display</button>
          <button onClick={() => void closeCustomerDisplay()}>Close display</button>
        </div>
        <h2>Scale</h2>
        <ScaleSettings c={c} update={update} />
      </section>
    </div>
  );
}

function PrinterPicker({ value, printers, onChange }: { value: PrinterTarget; printers: { name: string; displayName: string }[]; onChange: (p: PrinterTarget) => void }) {
  const desktop = !!window.pos;
  const width = value.kind === "html" ? 48 : value.width;
  return (
    <div className="form-grid">
      <label className="field">
        <span>Prints by</span>
        <select
          value={value.kind}
          onChange={(e) => {
            const k = e.target.value;
            onChange(k === "html" ? { kind: "html" } : k === "network" ? { kind: "network", host: "", port: 9100, width } : { kind: "system", name: printers[0]?.name ?? "", width });
          }}
        >
          <option value="html">System print (any printer)</option>
          {desktop && <option value="network">ESC/POS over the network (IP)</option>}
          {desktop && <option value="system">ESC/POS on a system printer (raw)</option>}
        </select>
      </label>
      {value.kind === "network" && (
        <>
          <label className="field">
            <span>Printer IP</span>
            <input value={value.host} placeholder="192.168.1.50" onChange={(e) => onChange({ ...value, host: e.target.value.trim() })} />
          </label>
          <label className="field">
            <span>Port</span>
            <input inputMode="numeric" value={value.port} onChange={(e) => onChange({ ...value, port: Number(e.target.value) || 9100 })} />
          </label>
        </>
      )}
      {value.kind === "system" && (
        <label className="field">
          <span>Printer</span>
          <select value={value.name} onChange={(e) => onChange({ ...value, name: e.target.value })}>
            {printers.map((p) => (
              <option key={p.name} value={p.name}>
                {p.displayName}
              </option>
            ))}
          </select>
          <small className="muted">
            Linux and macOS: a raw CUPS queue. Windows: the bytes go to the spooler as RAW; use the printer maker's ESC/POS driver
            or “Generic / Text Only” (some newer “v4” drivers refuse raw data).
          </small>
        </label>
      )}
      {value.kind !== "html" && (
        <label className="field">
          <span>Paper</span>
          <select value={value.width} onChange={(e) => onChange({ ...value, width: Number(e.target.value) as 32 | 42 | 48 })}>
            <option value={48}>80 mm (48 characters)</option>
            <option value={42}>80 mm (42 characters)</option>
            <option value={32}>58 mm (32 characters)</option>
          </select>
        </label>
      )}
    </div>
  );
}

function ScaleSettings({ c, update }: { c: DeviceConfig; update: (c: DeviceConfig) => void }) {
  const [w, setW] = useState<Weight | null>(null);
  const [stop, setStop] = useState<(() => Promise<void>) | null>(null);
  const [err, setErr] = useState("");
  const ports = useQuery({ queryKey: ["serialPorts"], queryFn: () => window.pos?.listSerialPorts() ?? Promise.resolve([]), enabled: !!window.pos });
  const choose = useMutation({ mutationFn: (id: string) => window.pos!.setSerialPort(id) });
  useEffect(() => () => void stop?.(), [stop]);
  if (!scaleSupported()) return <p className="muted small">Reading a scale needs the desktop app or Chrome (Web Serial).</p>;
  return (
    <>
      <label className="check">
        <input type="checkbox" checked={c.scale.enabled} onChange={(e) => update({ ...c, scale: { ...c.scale, enabled: e.target.checked } })} /> Read weights from a scale on a
        serial/USB port
      </label>
      <div className="row">
        <label className="field">
          <span>Baud rate</span>
          <select value={c.scale.baudRate} onChange={(e) => update({ ...c, scale: { ...c.scale, baudRate: Number(e.target.value) } })}>
            {[2400, 4800, 9600, 19200].map((b) => (
              <option key={b}>{b}</option>
            ))}
          </select>
        </label>
        {(ports.data?.length ?? 0) > 0 && (
          <label className="field">
            <span>Port</span>
            <select onChange={(e) => choose.mutate(e.target.value)} defaultValue="">
              <option value="">Ask / only one</option>
              {ports.data!.map((p) => (
                <option key={p.portId} value={p.portId}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <div className="row">
        {stop ? (
          <button onClick={() => void stop().then(() => setStop(null))}>Stop</button>
        ) : (
          <button
            onClick={() =>
              void watchScale(c.scale.baudRate, setW).then(
                (s) => setStop(() => s),
                (e) => setErr(errorMessage(e)),
              )
            }
          >
            Test the scale
          </button>
        )}
        {w && (
          <span className="strong">
            {(w.grams / 1000).toFixed(3)} kg {w.stable ? "" : "(settling)"}
          </span>
        )}
      </div>
      {err && <div className="banner error">{err}</div>}
    </>
  );
}

/** The caller's approval PIN: managers type it on a cashier's till to approve voids, discounts, refunds, cash out. */
export function PinTab({ business }: { business: Business }) {
  const has = useQuery({ queryKey: ["pin", business.id], queryFn: () => api.hasPin(business.id) });
  const [pin, setPin] = useState("");
  const [done, setDone] = useState(false);
  const save = useMutation({ mutationFn: () => api.setPin(business.id, pin), onSuccess: () => (setPin(""), setDone(true), void has.refetch()) });
  return (
    <form className="panel narrow" onSubmit={(e) => (e.preventDefault(), save.mutate())}>
      <h2>My approval PIN</h2>
      <p className="muted small">
        When a cashier needs a manager (a void, a big discount, a refund, cash out), you type this PIN on their screen. {has.data?.hasPin ? "You have a PIN; set a new one to change it." : "You have no PIN yet."}
      </p>
      <label className="field">
        <span>New PIN (4–8 digits)</span>
        <input type="password" inputMode="numeric" autoComplete="new-password" maxLength={8} value={pin} onChange={(e) => (setDone(false), setPin(e.target.value.replace(/\D/g, "")))} />
      </label>
      <div className="row">
        <button className="primary" disabled={pin.length < 4 || save.isPending}>
          Save PIN
        </button>
        {done && <span className="ok-text">Saved</span>}
      </div>
      <ErrorBanner error={save.error} />
    </form>
  );
}
