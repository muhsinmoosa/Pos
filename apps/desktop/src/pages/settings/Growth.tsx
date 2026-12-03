import type { Business, CardTerminal, GrowthSection, GrowthSettings, MessageTemplate } from "@pos/api-client";
import { parseMoney, toMoneyInput } from "@pos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { ErrorBanner } from "../../components/Notices";
import { api } from "../../lib/api";
import { money } from "../../lib/format";

/** Loads the business's growth settings and saves one section; children get the current values. */
function useGrowth(bid: string) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["growth", bid], queryFn: () => api.growthSettings(bid) });
  const save = useMutation({
    mutationFn: ({ section, value }: { section: GrowthSection; value: GrowthSettings[GrowthSection] }) =>
      api.updateGrowthSettings(bid, section, value as never),
    onSuccess: (g) => qc.setQueryData(["growth", bid], g),
  });
  return { q, save };
}

function Section<S extends GrowthSection>({
  business,
  section,
  title,
  intro,
  children,
}: {
  business: Business;
  section: S;
  title: string;
  intro?: ReactNode;
  children: (v: GrowthSettings[S], set: (v: GrowthSettings[S]) => void, g: GrowthSettings) => ReactNode;
}) {
  const { q, save } = useGrowth(business.id);
  const [v, setV] = useState<GrowthSettings[S] | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (q.data) setV(q.data[section]);
  }, [q.data, section]);
  if (!q.data || !v) return <ErrorBanner error={q.error} />;
  const readOnly = !business.role;
  return (
    <form
      className="panel narrow"
      onSubmit={(e) => {
        e.preventDefault();
        setSaved(false);
        save.mutate({ section, value: v }, { onSuccess: () => setSaved(true) });
      }}
    >
      <h2>{title}</h2>
      {intro && <p className="muted small">{intro}</p>}
      {readOnly && <div className="banner">Only business owners and admins can change these settings.</div>}
      <fieldset disabled={readOnly}>
        {children(v, (x) => (setSaved(false), setV(x)), q.data)}
        <div className="row">
          <button className="primary" disabled={save.isPending}>
            Save
          </button>
          {saved && <span className="ok-text">Saved</span>}
        </div>
      </fieldset>
      <ErrorBanner error={save.error} />
    </form>
  );
}

export function LoyaltyTab({ business }: { business: Business }) {
  const cur = business.currency;
  return (
    <Section business={business} section="loyalty" title="Loyalty points" intro="Customers earn points on what they spend and pay with them later (payment method “Points”).">
      {(v, set) => (
        <>
          <label className="check">
            <input type="checkbox" checked={v.enabled} onChange={(e) => set({ ...v, enabled: e.target.checked })} /> Customers earn and use points
          </label>
          <div className="form-grid">
            <label className="field">
              <span>One point for every</span>
              <input inputMode="decimal" value={toMoneyInput(v.spendPerPoint, cur)} onChange={(e) => set({ ...v, spendPerPoint: parseMoney(e.target.value, cur) || 0 })} />
            </label>
            <label className="field">
              <span>A point is worth</span>
              <input inputMode="decimal" value={toMoneyInput(v.pointValue, cur)} onChange={(e) => set({ ...v, pointValue: parseMoney(e.target.value, cur) || 0 })} />
            </label>
            <label className="field">
              <span>Use at least (points)</span>
              <input inputMode="numeric" value={v.minRedeem} onChange={(e) => set({ ...v, minRedeem: Number(e.target.value) || 0 })} />
            </label>
            <label className="field">
              <span>Points expire after (days, 0 = never)</span>
              <input inputMode="numeric" value={v.expiryDays} onChange={(e) => set({ ...v, expiryDays: Number(e.target.value) || 0 })} />
            </label>
          </div>
          {v.spendPerPoint > 0 && v.pointValue > 0 && (
            <p className="muted small">
              Spending {money(v.spendPerPoint * 100, cur)} earns 100 points, worth {money(v.pointValue * 100, cur)} ({((v.pointValue / v.spendPerPoint) * 100).toFixed(2)}% back).
            </p>
          )}
        </>
      )}
    </Section>
  );
}

export function MessagingTab({ business }: { business: Business }) {
  return (
    <div className="grid2 top">
      <Section business={business} section="messaging" title="Messages" intro="Bills and dues reminders by WhatsApp or SMS, only to customers who agreed (or ask at the counter).">
        {(v, set, g) => (
          <>
            <label className="check">
              <input type="checkbox" checked={v.enabled} onChange={(e) => set({ ...v, enabled: e.target.checked })} /> Send messages
            </label>
            <label className="field">
              <span>Channel</span>
              <select value={v.channel} onChange={(e) => set({ ...v, channel: e.target.value as "whatsapp" | "sms" })}>
                <option value="whatsapp">WhatsApp</option>
                <option value="sms">SMS</option>
              </select>
            </label>
            {!g.available.channels.includes(v.channel) && <div className="banner">This server isn't set up to send {v.channel} yet.</div>}
            <label className="check">
              <input type="checkbox" checked={v.autoReceipt} onChange={(e) => set({ ...v, autoReceipt: e.target.checked })} /> Send every bill to customers who agreed
            </label>
          </>
        )}
      </Section>
      <Templates business={business} />
    </div>
  );
}

function Templates({ business }: { business: Business }) {
  const q = useQuery({ queryKey: ["templates", business.id], queryFn: () => api.messageTemplates(business.id) });
  return (
    <section className="panel">
      <h2>Templates</h2>
      <p className="muted small">
        Placeholders: {"{{name}}"}, {"{{store}}"}, {"{{business}}"}, {"{{no}}"}, {"{{total}}"}, {"{{link}}"}, {"{{balance}}"}. WhatsApp needs a template approved by Meta: give
        its name, with its parameters in the same order as the placeholders.
      </p>
      <ErrorBanner error={q.error} />
      {q.data?.map((t) => <TemplateRow key={t.key + t.channel} business={business} t={t} onSaved={() => void q.refetch()} />)}
    </section>
  );
}

function TemplateRow({ business, t, onSaved }: { business: Business; t: MessageTemplate; onSaved: () => void }) {
  const [f, setF] = useState({ body: t.body, providerTemplate: t.providerTemplate });
  const save = useMutation({ mutationFn: () => api.saveMessageTemplate(business.id, t.key, t.channel, { ...f, language: t.language }), onSuccess: onSaved });
  return (
    <form className="template" onSubmit={(e) => (e.preventDefault(), save.mutate())}>
      <div className="strong">
        {t.key === "receipt" ? "Bill" : "Dues reminder"} · {t.channel === "whatsapp" ? "WhatsApp" : "SMS"} {!t.custom && <span className="muted small">(built in)</span>}
      </div>
      <textarea rows={2} value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} disabled={!business.role} />
      {t.channel === "whatsapp" && (
        <input placeholder="Approved template name" value={f.providerTemplate} onChange={(e) => setF({ ...f, providerTemplate: e.target.value })} disabled={!business.role} />
      )}
      {business.role && (
        <div className="row">
          <button className="small" disabled={save.isPending}>
            Save
          </button>
          {t.custom && (
            <button type="button" className="small" onClick={() => (setF({ body: "", providerTemplate: "" }), void api.saveMessageTemplate(business.id, t.key, t.channel, { body: "" }).then(onSaved))}>
              Use built-in
            </button>
          )}
        </div>
      )}
      <ErrorBanner error={save.error} />
    </form>
  );
}

export function EInvoiceTab({ business }: { business: Business }) {
  return (
    <Section
      business={business}
      section="einvoice"
      title="E-invoices"
      intro={
        <>
          India: B2B invoices and credit notes get an IRN and signed QR from the e-invoice portal through a GST Suvidha Provider. It is required once aggregate turnover
          passes the threshold (₹5 crore since August 2023; check gst.gov.in), and e-way bills for goods moved over ₹50,000. Saudi Arabia: every invoice prints the ZATCA QR code.
        </>
      }
    >
      {(v, set, g) => (
        <>
          {!g.available.einvoiceKind && <div className="banner">E-invoicing isn't built in for this business's country yet. Set the country in Tax &amp; legal.</div>}
          <label className="check">
            <input type="checkbox" checked={v.enabled} onChange={(e) => set({ ...v, enabled: e.target.checked })} /> Make e-invoices
          </label>
          {g.available.einvoiceKind === "in_irn" && (
            <>
              <label className="field">
                <span>Provider (GSP)</span>
                <select value={v.provider} onChange={(e) => set({ ...v, provider: e.target.value })}>
                  <option value="">Choose…</option>
                  {g.available.einvoiceProviders.map((p) => (
                    <option key={p} value={p}>
                      {p === "sandbox" ? "Sandbox (test, no real IRN)" : p.toUpperCase()}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>API user name for your GSTIN</span>
                <input value={v.userName} onChange={(e) => set({ ...v, userName: e.target.value })} />
              </label>
              <label className="check">
                <input type="checkbox" checked={v.ewayBill} onChange={(e) => set({ ...v, ewayBill: e.target.checked })} /> Offer e-way bills
              </label>
            </>
          )}
        </>
      )}
    </Section>
  );
}

export function AccountingTab({ business }: { business: Business }) {
  const rates = useQuery({ queryKey: ["taxRates", business.id], queryFn: () => api.taxRates(business.id) });
  const comps = [...new Set((rates.data ?? []).flatMap((r) => [...r.components, ...(r.interComponents ?? [])].map((c) => c.name)))];
  const label: Record<string, string> = {
    sales: "Sales",
    sales_returns: "Sales returns",
    cash: "Cash",
    card: "Card",
    upi: "UPI",
    bank: "Bank",
    cheque: "Cheques",
    other: "Other receipts",
    account: "Credit sales (no customer)",
    points: "Loyalty points used",
    voucher: "Gift vouchers",
    round_off: "Round off",
    charges: "Service / packing charges",
  };
  return (
    <Section business={business} section="accounting" title="Accounting export" intro="Ledger names in your books for the Tally and journal exports (Reports → Exports). Leave blank for the default.">
      {(v, set, g) => (
        <>
          <label className="field">
            <span>Company name in Tally</span>
            <input value={v.company} placeholder={business.legalName || business.name} onChange={(e) => set({ ...v, company: e.target.value })} />
          </label>
          <div className="form-grid">
            {[...g.available.ledgerRoles, ...comps.map((c) => `tax:${c}`)].map((role) => (
              <label key={role} className="field">
                <span>{label[role] ?? `Tax: ${role.slice(4)}`}</span>
                <input value={v.ledgers[role] ?? ""} placeholder={defaultLedger(role)} onChange={(e) => set({ ...v, ledgers: { ...v.ledgers, [role]: e.target.value } })} />
              </label>
            ))}
          </div>
        </>
      )}
    </Section>
  );
}

const defaultLedger = (role: string) =>
  ({
    sales: "Sales",
    sales_returns: "Sales Returns",
    cash: "Cash",
    card: "Card Receipts",
    upi: "UPI Receipts",
    bank: "Bank",
    cheque: "Cheques in Hand",
    other: "Other Receipts",
    account: "Sundry Debtors",
    points: "Loyalty Points Redeemed",
    voucher: "Gift Vouchers",
    round_off: "Round Off",
    charges: "Service Charges",
  })[role] ?? `Output ${role.slice(4)}`;

const providerName = (t: string) =>
  ({ sandbox: "Sandbox (test terminal)", pinelabs: "Pine Labs (Plutus Cloud)", razorpay_pos: "Razorpay POS (Ezetap)" })[t] ?? t;

const upiProviderName = (t: string) => ({ sandbox: "Sandbox (test QR that pays itself)", razorpay: "Razorpay" })[t] ?? t;

export function PaymentsTab({ business }: { business: Business }) {
  const stores = useQuery({ queryKey: ["stores", business.id], queryFn: () => api.stores(business.id) });
  return (
    <Section
      business={business}
      section="payments"
      title="Payments"
      intro="UPI QR codes carry the exact amount; card terminals get the amount pushed from the till. UPI works in India only."
    >
      {(v, set, g) => {
        const fields = g.available.terminalFields ?? {};
        const upiProviders = g.available.upiProviders ?? [];
        const upiFields = g.available.upiProviderFields ?? {};
        const accountFields = (p: string) => {
          const f = (fields[p] ?? []).filter((x) => !x.device);
          return f.length ? f : (upiFields[p] ?? []);
        };
        const deviceFields = (p: string) => (fields[p] ?? []).filter((f) => f.device);
        const providers = g.available.terminals;
        // Providers whose account the business may need: offered ones with account fields.
        const accounts = [
          ...providers.filter((p) => accountFields(p).length > 0),
          // The UPI provider's account: when it is chosen, or still saved (so it can be removed).
          ...upiProviders.filter((p) => !providers.includes(p) && (upiFields[p] ?? []).length > 0 && (v.upiProvider === p || v.connected.includes(p))),
        ];
        const accountTitle = (p: string) => (providers.includes(p) ? providerName(p) : upiProviderName(p));
        const setCred = (p: string, name: string, value: string) =>
          set({ ...v, credentials: { ...v.credentials, [p]: { ...(v.credentials?.[p] ?? {}), [name]: value } } });
        const setTerminal = (i: number, t: CardTerminal) => set({ ...v, terminals: v.terminals.map((x, j) => (j === i ? t : x)) });
        return (
          <>
            {(upiProviders.length > 0 || v.upiProvider) && (
              <label className="field">
                <span>Who confirms a UPI QR payment</span>
                <select value={v.upiProvider ?? ""} onChange={(e) => set({ ...v, upiProvider: e.target.value })}>
                  <option value="">Cashier confirms (checks your UPI app)</option>
                  {upiProviders.map((p) => (
                    <option key={p} value={p}>
                      {upiProviderName(p)} confirms (the till finishes by itself)
                    </option>
                  ))}
                  {v.upiProvider && !upiProviders.includes(v.upiProvider) && <option value={v.upiProvider}>{upiProviderName(v.upiProvider)} (no longer offered)</option>}
                </select>
              </label>
            )}
            {v.upiProvider ? (
              <p className="muted small">
                {upiProviderName(v.upiProvider)} makes a QR code for each bill and tells the till when it is paid, so nobody has to check a phone.
                The money goes to your {upiProviderName(v.upiProvider)} account{(upiFields[v.upiProvider] ?? []).length > 0 ? "; enter it below" : ""}.
              </p>
            ) : (
              <label className="field">
                <span>UPI ID for QR codes</span>
                <input value={v.upiVpa} placeholder="shopname@okaxis" onChange={(e) => set({ ...v, upiVpa: e.target.value.trim() })} />
              </label>
            )}
            <label className="field">
              <span>Name shown to the payer</span>
              <input value={v.upiPayee} placeholder={business.name} onChange={(e) => set({ ...v, upiPayee: e.target.value })} />
            </label>

            {accounts.map((p) => {
              const saved = v.connected.includes(p);
              const removing = v.credentials?.[p] === null;
              return (
                <div key={p}>
                  <h3>{accountTitle(p)} account</h3>
                  <p className="muted small">
                    {removing
                      ? "The account will be removed when you save."
                      : saved
                        ? "Saved. The values are never shown again; fill in a field only to change it."
                        : providers.includes(p)
                          ? "From your provider's onboarding mail. Saved encrypted."
                          : "From the API keys page of your account with them. Saved encrypted."}
                  </p>
                  {!removing &&
                    accountFields(p).map((f) => (
                      <label className="field" key={f.name}>
                        <span>{f.label}</span>
                        <input
                          type={f.secret ? "password" : "text"}
                          autoComplete="off"
                          placeholder={saved ? "unchanged" : ""}
                          value={v.credentials?.[p]?.[f.name] ?? ""}
                          onChange={(e) => setCred(p, f.name, e.target.value)}
                        />
                      </label>
                    ))}
                  {saved && !removing && (
                    <button type="button" onClick={() => set({ ...v, credentials: { ...v.credentials, [p]: null } })}>
                      Remove account
                    </button>
                  )}
                </div>
              );
            })}

            <h3>Card terminals</h3>
            <p className="muted small">
              Each till picks its counter's terminal the first time it takes a card and remembers it. A terminal for “Any store”
              can be used everywhere.
            </p>
            {v.terminals.length > 0 && (
              <table className="table compact">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Provider</th>
                    <th>Store</th>
                    <th>Device</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {v.terminals.map((t, i) => (
                    <tr key={i}>
                      <td>
                        <input value={t.name} placeholder="Counter 1" onChange={(e) => setTerminal(i, { ...t, name: e.target.value })} />
                      </td>
                      <td>
                        <select value={t.provider} onChange={(e) => setTerminal(i, { ...t, provider: e.target.value, device: {} })}>
                          {providers.map((p) => (
                            <option key={p} value={p}>
                              {providerName(p)}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <select value={t.storeId} onChange={(e) => setTerminal(i, { ...t, storeId: e.target.value })}>
                          <option value="">Any store</option>
                          {(stores.data ?? []).map((st) => (
                            <option key={st.id} value={st.id}>
                              {st.name}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>
                        {deviceFields(t.provider).map((f) => (
                          <input
                            key={f.name}
                            placeholder={f.label}
                            title={f.label}
                            value={t.device[f.name] ?? ""}
                            onChange={(e) => setTerminal(i, { ...t, device: { ...t.device, [f.name]: e.target.value } })}
                          />
                        ))}
                      </td>
                      <td>
                        <button type="button" onClick={() => set({ ...v, terminals: v.terminals.filter((_, j) => j !== i) })}>
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {providers.length > 0 ? (
              <button
                type="button"
                onClick={() =>
                  set({
                    ...v,
                    terminals: [...v.terminals, { id: "", name: `Counter ${v.terminals.length + 1}`, provider: providers[0], storeId: "", device: {} }],
                  })
                }
              >
                Add card terminal
              </button>
            ) : (
              <p className="muted small">This server offers no card terminal provider.</p>
            )}
          </>
        );
      }}
    </Section>
  );
}
