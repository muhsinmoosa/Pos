import type { FloorTable, RestaurantOrderInput } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Modal } from "../../components/Modal";
import { ErrorBanner, isApiStatus } from "../../components/Notices";
import { api, errorMessage, uuid } from "../../lib/api";
import { minutesSince } from "../../lib/format";
import { NoOutlet, orderPlace, OrderStatusBadge, typeLabel, useNow, useOutlet } from "./common";
import { isOffline, restaurantOutbox } from "./outbox";

/** Tables by area with their running orders; takeaway and delivery orders under them. */
export function FloorPage() {
  const { sid, store, m, perm } = useOutlet();
  const nav = useNavigate();
  const now = useNow(30_000);
  const [seat, setSeat] = useState<FloorTable | null>(null);
  const [newType, setNewType] = useState<"takeaway" | "delivery" | null>(null);
  const floor = useQuery({
    queryKey: ["restaurant", "floor", sid],
    queryFn: () => api.restaurant.floor(sid),
    enabled: !!sid,
    refetchInterval: 10_000,
  });
  const running = useQuery({
    queryKey: ["restaurant", "orders", sid, "running-counter"],
    queryFn: () => api.restaurant.orders(sid, { status: "running", limit: 100 }),
    enabled: !!sid,
    refetchInterval: 15_000,
  });
  if (!store) return <NoOutlet />;

  const tables = floor.data ?? [];
  const areas = new Map<string, FloorTable[]>();
  for (const t of tables) areas.set(t.table.area || "Tables", [...(areas.get(t.table.area || "Tables") ?? []), t]);
  const counter = (running.data?.items ?? []).filter((o) => o.type === "takeaway" || o.type === "delivery");
  const busy = tables.filter((t) => t.order).length;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Floor</h1>
        <span className="muted">
          {store.name} · {busy} of {tables.length} tables occupied
        </span>
        <div className="spacer" />
        <span className="legend">
          <i className="tdot free" /> free <i className="tdot open" /> running <i className="tdot billed" /> billed
        </span>
        {perm.take && (
          <>
            <button onClick={() => setNewType("takeaway")} data-testid="new-takeaway">
              + Takeaway
            </button>
            <button onClick={() => setNewType("delivery")}>+ Delivery</button>
          </>
        )}
      </div>
      <ErrorBanner error={floor.error} />
      {floor.isLoading && <p className="muted">Loading…</p>}
      {floor.data && tables.length === 0 && (
        <div className="empty">No tables yet. A manager can add them under Stock → Tables. Takeaway and delivery work without tables.</div>
      )}
      {[...areas].map(([area, list]) => (
        <section key={area} className="floor-area">
          <h3>{area}</h3>
          <div className="table-grid" data-testid="floor-grid">
            {list.map((t) => {
              const o = t.order;
              const state = o ? o.status : "free";
              return (
                <button
                  key={t.table.id}
                  className={`table-tile ${state}`}
                  data-testid="table-tile"
                  disabled={!perm.take && !o}
                  onClick={() => (o ? nav(`/restaurant/order/${o.id}`) : perm.take && setSeat(t))}
                >
                  <div className="row between">
                    <span className="table-name">{t.table.name}</span>
                    <span className="muted small">{t.table.seats} seats</span>
                  </div>
                  {o ? (
                    <>
                      <div className="table-total">{m(o.total)}</div>
                      <div className="muted small">
                        #{o.number} · {o.covers ? `${o.covers} pax · ` : ""}
                        {minutesSince(o.openedAt, now)} min
                        {o.waiterName && ` · ${o.waiterName}`}
                      </div>
                      <div className="chips">
                        {o.status === "billed" && <span className="badge warn small">Billed</span>}
                        {o.unsent > 0 && <span className="badge danger small">{o.unsent} unsent</span>}
                        {o.readyKots > 0 && <span className="badge ok small">{o.readyKots} ready</span>}
                        {o.guestLines > 0 && <span className="badge warn small">{o.guestLines} guest order</span>}
                        {o.checks > 0 && <span className="badge small">{o.checks} split check{o.checks === 1 ? "" : "s"}</span>}
                      </div>
                    </>
                  ) : (
                    <div className="muted">Free</div>
                  )}
                </button>
              );
            })}
          </div>
        </section>
      ))}
      {counter.length > 0 && (
        <section className="floor-area">
          <h3>Takeaway & delivery</h3>
          <div className="table-grid">
            {counter.map((o) => (
              <button key={o.id} className={`table-tile ${o.status}`} onClick={() => nav(`/restaurant/order/${o.id}`)}>
                <div className="row between">
                  <span className="table-name">#{o.number}</span>
                  <OrderStatusBadge order={o} />
                </div>
                <div className="table-total">{m(o.total)}</div>
                <div className="muted small">{orderPlace(o)}</div>
              </button>
            ))}
          </div>
        </section>
      )}
      {seat && (
        <NewOrderModal
          sid={sid}
          init={{ type: "dine_in", tableId: seat.table.id, covers: Math.min(2, seat.table.seats || 2) }}
          title={`Table ${seat.table.name}`}
          onClose={() => setSeat(null)}
        />
      )}
      {newType && <NewOrderModal sid={sid} init={{ type: newType }} title={`New ${typeLabel[newType].toLowerCase()}`} onClose={() => setNewType(null)} />}
    </div>
  );
}

/** Opens an order: covers for a table; customer details for takeaway / delivery. Goes to the order screen. */
function NewOrderModal({ sid, init, title, onClose }: { sid: string; init: RestaurantOrderInput; title: string; onClose: () => void }) {
  const qc = useQueryClient();
  const nav = useNavigate();
  const [id] = useState(uuid);
  const [covers, setCovers] = useState(String(init.covers ?? ""));
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [address, setAddress] = useState("");
  const [note, setNote] = useState("");
  const dineIn = init.type === "dine_in";
  const n = Number(covers || 0);
  const ok = Number.isInteger(n) && n >= 0 && n <= 200 && (init.type !== "delivery" || address.trim());
  const create = useMutation({
    mutationFn: async () => {
      const input = {
        ...init,
        id,
        covers: dineIn ? n : undefined,
        customer: dineIn ? undefined : { name: name.trim(), phone: phone.trim(), address: address.trim() },
        note: note.trim() || undefined,
      };
      try {
        return await api.restaurant.createOrder(sid, input);
      } catch (e) {
        if (!isOffline(e)) throw e;
        // Offline: the order opens here and reaches the server when the connection is back (same id, idempotent).
        restaurantOutbox.enqueue(sid, { kind: "create", order: input }, errorMessage(e));
        return null;
      }
    },
    onSuccess: (o) => {
      void qc.invalidateQueries({ queryKey: ["restaurant", "floor", sid] });
      if (o) qc.setQueryData(["restaurant", "order", sid, o.id], o);
      nav(`/restaurant/order/${id}`);
    },
    onError: () => void qc.invalidateQueries({ queryKey: ["restaurant", "floor", sid] }),
  });
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary lg" disabled={!ok || create.isPending} onClick={() => create.mutate()} data-testid="open-order">
            {create.isPending ? "Opening…" : "Open order"}
          </button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (ok && !create.isPending) create.mutate();
        }}
      >
        {dineIn ? (
          <>
            <label className="field">
              <span>Guests (covers)</span>
              <input className="xl-input" inputMode="numeric" value={covers} onChange={(e) => setCovers(e.target.value)} autoFocus name="covers" />
            </label>
            <div className="quick-cash">
              {[1, 2, 3, 4, 5, 6, 8].map((c) => (
                <button type="button" key={c} className="pad-btn" onClick={() => setCovers(String(c))}>
                  {c}
                </button>
              ))}
            </div>
          </>
        ) : (
          <div className="form-grid">
            <label className="field">
              <span>Customer name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} autoFocus maxLength={100} />
            </label>
            <label className="field">
              <span>Phone</span>
              <input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" maxLength={30} />
            </label>
            {init.type === "delivery" && (
              <label className="field span2">
                <span>Delivery address</span>
                <textarea rows={3} value={address} onChange={(e) => setAddress(e.target.value)} maxLength={500} required />
              </label>
            )}
          </div>
        )}
        <label className="field">
          <span>Order note (optional)</span>
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
        </label>
        <button type="submit" hidden />
        {isApiStatus(create.error, 409) ? (
          <div className="banner error">This table already has a running order — open it from the floor instead.</div>
        ) : (
          <ErrorBanner error={create.error} />
        )}
      </form>
    </Modal>
  );
}
