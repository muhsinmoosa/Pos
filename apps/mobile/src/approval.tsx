import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { Text } from "react-native";
import { ApiError } from "@pos/api-client";
import { Prompt } from "./Prompt";
import { colors } from "./theme";

/**
 * Manager approval by PIN (same contract as the desktop's lib/approval.tsx):
 *
 *   const approve = useApproval();
 *   await approve((pin) => api.retail.refund(sid, saleId, { …, approvalPin: pin }), "Refund");
 *
 * The call runs without a PIN first; on 403, or 409 on approvalPin, a manager types their PIN and it is retried.
 * Cancelling rejects with ApprovalCancelled (check with isApprovalCancelled and stay quiet).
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
  const resolver = useRef<((pin: string | null) => void) | null>(null);

  const askPin = (what: string, error: string) =>
    new Promise<string | null>((resolve) => {
      resolver.current = resolve;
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
      <Prompt
        visible={!!ask}
        title="Manager approval"
        message={ask ? `${ask.what} needs a manager. Manager PIN:` : undefined}
        keyboardType="number-pad"
        onSubmit={(t) => answer(t.replace(/\D/g, "") || null)}
        onCancel={() => answer(null)}
        extra={ask?.error ? <Text style={{ color: colors.danger }}>{ask.error}</Text> : null}
      />
    </Ctx.Provider>
  );
}

export function useApproval(): Run {
  const run = useContext(Ctx);
  if (!run) throw new Error("useApproval outside ApprovalProvider");
  return run;
}

export const isApprovalCancelled = (e: unknown) => e instanceof ApprovalCancelled;
