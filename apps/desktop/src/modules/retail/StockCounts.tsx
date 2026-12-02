import { ApiError, type CountLine, type StockCount } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ErrorBanner } from "../../components/Notices";
import { api, errorMessage } from "../../lib/api";
import { dateTime, money, qty } from "../../lib/format";
import { useSession } from "../../lib/session";
import { parseQty, ProductSearch } from "./backoffice";

/** Stock takes: managers open and apply them; anyone who sells may count by scanning. */
export function StockCountsPage() {
  const { store, can, currency } = useSession();
  const sid = store?.id ?? "";
  const qc = useQueryClient();
  const [open, setOpen] = useState<string | null>(null);
  const [name, setName] = useState("");
  const counts = useQuery({ queryKey: ["counts", sid], queryFn: () => api.retail.counts(sid), enabled: !!sid });
  const create = useMutation({
    mutationFn: () => api.retail.openCount(sid, name.trim() || undefined),
    onSuccess: (c) => {
      setName("");
      void qc.invalidateQueries({ queryKey: ["counts", sid] });
      setOpen(c.id);
    },
  });

  if (!store) return <div className="empty">Select a store.</div>;
  if (open) return <CountScreen sid={sid} id={open} onBack={() => setOpen(null)} />;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Stock counts</h1>
        <span className="muted">{store.name}</span>
      </div>
      {can.manager && (
        <form
          className="filters"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <input className="search" placeholder="Name, e.g. Aisle 3 or Month end" value={name} onChange={(e) => setName(e.target.value)} />
          <button className="primary" disabled={create.isPending}>
            + Open a count
          </button>
        </form>
      )}
      <ErrorBanner error={counts.error ?? create.error} />
      <table className="table">
        <thead>
          <tr>
            <th>#</th>
            <th>Name</th>
            <th>Status</th>
            <th>Opened</th>
            <th className="num">Products counted</th>
            <th className="num">Variance at cost</th>
          </tr>
        </thead>
        <tbody>
          {counts.data?.map((c) => (
            <tr key={c.id} className="clickable" onClick={() => setOpen(c.id)}>
              <td>{c.number}</td>
              <td className="strong">{c.name || "Stock count"}</td>
              <td>
                <span className={`badge ${c.status === "open" ? "warn" : c.status === "applied" ? "ok" : ""}`}>{c.status}</span>
              </td>
              <td className="muted small">{dateTime(c.createdAt, store.timezone)}</td>
              <td className="num">{c.linesCounted}</td>
              <td className={`num ${c.varianceValue < 0 ? "error-text" : ""}`}>{money(c.varianceValue, currency)}</td>
            </tr>
          ))}
          {counts.data?.length === 0 && (
            <tr>
              <td colSpan={6} className="empty">
                No stock counts yet.{can.manager ? "" : " A manager opens a count; then you can scan items into it."}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function CountScreen({ sid, id, onBack }: { sid: string; id: string; onBack: () => void }) {
  const { store, business, can, currency } = useSession();
  const qc = useQueryClient();
  const scanRef = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState("");
  const [setTo, setSetTo] = useState("");
  const [flash, setFlash] = useState<{ ok: boolean; text: string } | null>(null);
  const [onlyVariance, setOnlyVariance] = useState(false);
  const key = ["counts", sid, id];
  const count = useQuery({ queryKey: key, queryFn: () => api.retail.count(sid, id) });
  const c = count.data;
  const isOpen = c?.status === "open";

  const refocus = () => setTimeout(() => scanRef.current?.focus(), 0);
  const merge = (line: CountLine) =>
    qc.setQueryData<StockCount>(key, (old) => {
      if (!old) return old;
      const lines = old.lines ?? [];
      const i = lines.findIndex((l) => l.productId === line.productId);
      const next = i < 0 ? [line, ...lines] : lines.map((l, j) => (j === i ? line : l));
      return { ...old, lines: next, linesCounted: next.length, varianceValue: next.reduce((s, l) => s + l.varianceValue, 0) };
    });

  const item = useMutation({
    mutationFn: (input: Parameters<typeof api.retail.countItem>[2]) => api.retail.countItem(sid, id, input),
    onSuccess: (line) => {
      merge(line);
      setFlash({ ok: true, text: `${line.name}: ${qty(line.counted, line.unit)}` });
      refocus();
    },
    onError: (e) => {
      setFlash({ ok: false, text: e instanceof ApiError && e.status === 404 ? "Unknown code." : errorMessage(e) });
      refocus();
    },
  });
  const apply = useMutation({
    mutationFn: () => api.retail.applyCount(sid, id),
    onSuccess: (r) => {
      qc.setQueryData(key, { ...c, ...r });
      void qc.invalidateQueries({ queryKey: ["counts", sid] });
      void qc.invalidateQueries({ queryKey: ["inventory", sid] });
    },
  });
  const cancel = useMutation({
    mutationFn: () => api.retail.cancelCount(sid, id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["counts", sid] });
      onBack();
    },
  });

  const scan = () => {
    const text = code.trim();
    if (!text) return;
    const n = setTo.trim() ? parseQty(setTo, "kg") : undefined;
    if (n !== undefined && (!Number.isFinite(n) || n < 0)) return setFlash({ ok: false, text: "Enter a valid quantity." });
    item.mutate(n === undefined ? { code: text } : { code: text, quantity: n, set: true });
    setCode("");
    setSetTo("");
  };

  const lines = (c?.lines ?? []).filter((l) => !onlyVariance || l.variance !== 0);
  const short = (c?.lines ?? []).reduce((s, l) => s + Math.min(0, l.varianceValue), 0);
  const over = (c?.lines ?? []).reduce((s, l) => s + Math.max(0, l.varianceValue), 0);

  return (
    <div className="page">
      <div className="page-head">
        <button onClick={onBack}>← Counts</button>
        <h1>{c ? c.name || `Stock count ${c.number}` : "Stock count"}</h1>
        {c && <span className={`badge ${isOpen ? "warn" : c.status === "applied" ? "ok" : ""}`}>{c.status}</span>}
        <div className="spacer" />
        {isOpen && can.manager && (
          <>
            <button
              className="danger"
              disabled={cancel.isPending}
              onClick={() => confirm("Cancel this count? Nothing is changed in stock.") && cancel.mutate()}
            >
              Cancel count
            </button>
            <button
              className="primary"
              disabled={apply.isPending || !c?.lines?.length}
              onClick={() =>
                confirm(`Apply this count? Stock of the ${c?.lines?.length ?? 0} counted products is set to what was counted.`) &&
                apply.mutate()
              }
            >
              Apply count
            </button>
          </>
        )}
      </div>
      <ErrorBanner error={count.error ?? apply.error ?? cancel.error} />
      {isOpen && (
        <div className="panel">
          <form
            className="scan-bar"
            onSubmit={(e) => {
              e.preventDefault();
              scan();
            }}
          >
            <input
              ref={scanRef}
              className="scan-input"
              autoFocus
              placeholder="Scan a barcode: adds 1 (a pack adds its size, a scale label its weight)"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            <input
              style={{ width: 140 }}
              inputMode="decimal"
              placeholder="Set qty (optional)"
              value={setTo}
              onChange={(e) => setSetTo(e.target.value)}
              title="Type a quantity first to set the counted quantity instead of adding"
            />
            <button className="primary" disabled={!code.trim() || item.isPending}>
              Count
            </button>
          </form>
          {flash && <div className={`banner ${flash.ok ? "" : "error"}`}>{flash.text}</div>}
          <div className="row" style={{ marginTop: 8 }}>
            <span className="muted small">No barcode?</span>
            <div className="grow">
              {business && (
                <ProductSearch
                  bid={business.id}
                  placeholder="Find a product to count"
                  onPick={(p) => item.mutate({ productId: p.id, quantity: 1 })}
                />
              )}
            </div>
          </div>
        </div>
      )}
      {c && (
        <div className="cards" style={{ marginTop: 16 }}>
          <div className="card">
            <div className="card-label">Products counted</div>
            <div className="card-value">{c.lines?.length ?? c.linesCounted}</div>
          </div>
          <div className="card warn">
            <div className="card-label">Short at cost</div>
            <div className="card-value">{money(short, currency)}</div>
          </div>
          <div className="card ok">
            <div className="card-label">Over at cost</div>
            <div className="card-value">{money(over, currency)}</div>
          </div>
          <div className="card">
            <div className="card-label">Net variance</div>
            <div className="card-value">{money(c.varianceValue, currency)}</div>
          </div>
        </div>
      )}
      <div className="filters">
        <label className="check">
          <input type="checkbox" checked={onlyVariance} onChange={(e) => setOnlyVariance(e.target.checked)} />
          Only lines with a variance
        </label>
        {c?.appliedAt && store && <span className="muted">Applied {dateTime(c.appliedAt, store.timezone)}</span>}
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>Product</th>
            <th className="num">Expected</th>
            <th className="num">Counted</th>
            <th className="num">Variance</th>
            <th className="num">Value at cost</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.productId}>
              <td className="strong">{l.name}</td>
              <td className="num">{qty(l.expected, l.unit)}</td>
              <td className="num">
                {isOpen ? (
                  <CountedInput line={l} onSet={(n) => item.mutate({ productId: l.productId, quantity: n, set: true })} />
                ) : (
                  qty(l.counted, l.unit)
                )}
              </td>
              <td className={`num strong ${l.variance < 0 ? "error-text" : l.variance > 0 ? "ok-text" : ""}`}>
                {l.variance > 0 ? "+" : ""}
                {qty(l.variance, l.unit)}
              </td>
              <td className={`num ${l.varianceValue < 0 ? "error-text" : ""}`}>{money(l.varianceValue, currency)}</td>
            </tr>
          ))}
          {c && lines.length === 0 && (
            <tr>
              <td colSpan={5} className="empty">
                {isOpen ? "Scan items to count them." : "Nothing was counted."}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/** The counted quantity of a line; typing a number and pressing Enter (or leaving the field) sets it. */
function CountedInput({ line, onSet }: { line: CountLine; onSet: (n: number) => void }) {
  const [text, setText] = useState(String(line.counted));
  const [seen, setSeen] = useState(line.counted);
  if (seen !== line.counted) {
    setSeen(line.counted);
    setText(String(line.counted));
  }
  const commit = () => {
    const n = parseQty(text, line.unit);
    if (Number.isFinite(n) && n >= 0 && n !== line.counted) onSet(n);
    else setText(String(line.counted));
  };
  return (
    <input
      className="qty-input"
      style={{ width: 90, textAlign: "right" }}
      inputMode="decimal"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
    />
  );
}
