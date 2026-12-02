import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { ApiError } from "@pos/api-client";
import { Modal } from "../components/Modal";

/**
 * Manager approval by PIN. Wrap a call that may need a manager (void, discount, refund, cash out):
 *
 *   const approve = useApproval();
 *   await approve((pin) => api.restaurant.voidLine(sid, oid, lid, { reason, approvalPin: pin }), "Void Paneer tikka");
 *
 * The call runs first without a PIN. If the server answers 403 (not allowed) or 409 on approvalPin (wrong PIN), a
 * manager is asked for their PIN on this screen and the call is retried with it. Cancelling rejects with
 * ApprovalCancelled.
 */
export class ApprovalCancelled extends Error {
  constructor() {
    super("Approval cancelled");
  }
}

type Run = <T>(call: (pin?: string) => Promise<T>, what: string) => Promise<T>;

const Ctx = createContext<Run | null>(null);

export const needsApproval = (e: unknown) =>
  e instanceof ApiError && (e.status === 403 || (e.status === 409 && e.body.field === "approvalPin"));

export function ApprovalProvider({ children }: { children: ReactNode }) {
  const [ask, setAsk] = useState<{ what: string; error: string } | null>(null);
  const [pin, setPin] = useState("");
  const resolver = useRef<((pin: string | null) => void) | null>(null);

  const askPin = (what: string, error: string) =>
    new Promise<string | null>((resolve) => {
      resolver.current = resolve;
      setPin("");
      setAsk({ what, error });
    });
  const answer = (v: string | null) => {
    setAsk(null);
    resolver.current?.(v);
    resolver.current = null;
  };

  const run: Run = useCallback(async (call, what) => {
    try {
      return await call();
    } catch (e) {
      if (!needsApproval(e)) throw e;
    }
    let error = "";
    for (;;) {
      const p = await askPin(what, error);
      if (p === null) throw new ApprovalCancelled();
      try {
        return await call(p);
      } catch (e) {
        if (!needsApproval(e)) throw e;
        error = "That PIN can't approve this. Try again.";
      }
    }
  }, []);

  return (
    <Ctx.Provider value={run}>
      {children}
      {ask && (
        <Modal
          title="Manager approval"
          onClose={() => answer(null)}
          footer={
            <>
              <button onClick={() => answer(null)}>Cancel</button>
              <button className="primary" disabled={pin.length < 4} onClick={() => answer(pin)}>
                Approve
              </button>
            </>
          }
        >
          <p>{ask.what} needs a manager.</p>
          <label>
            Manager PIN
            <input
              autoFocus
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={8}
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
              onKeyDown={(e) => e.key === "Enter" && pin.length >= 4 && answer(pin)}
            />
          </label>
          {ask.error && <div className="banner error">{ask.error}</div>}
        </Modal>
      )}
    </Ctx.Provider>
  );
}

export function useApproval(): Run {
  const run = useContext(Ctx);
  if (!run) throw new Error("useApproval outside ApprovalProvider");
  return run;
}

export const isApprovalCancelled = (e: unknown) => e instanceof ApprovalCancelled;
