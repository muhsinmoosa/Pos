import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useAuth } from "../auth/AuthContext";
import { ErrorBanner } from "../components/Notices";
import { api } from "../lib/api";
import { localTimezone } from "../lib/format";

const CURRENCIES = ["INR", "USD", "EUR", "GBP", "AED", "SAR", "SGD", "MYR", "IDR", "BDT", "LKR", "NPR", "PKR", "KES", "NGN", "ZAR", "AUD", "CAD"];

export function OnboardingPage() {
  const qc = useQueryClient();
  const { signOut } = useAuth();
  const [name, setName] = useState("");
  const [currency, setCurrency] = useState("INR");
  const [pricesIncludeTax, setPit] = useState(true);
  const [storeName, setStoreName] = useState("Main store");
  const [timezone, setTimezone] = useState(localTimezone());

  const create = useMutation({
    mutationFn: () => api.createBusiness({ name: name.trim(), currency, pricesIncludeTax, storeName: storeName.trim(), timezone }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["me"] }),
  });

  return (
    <div className="signin">
      <form
        className="signin-card wide"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <h1>Set up your business</h1>
        <p className="muted">You can change these later in Settings. You start on the Free plan (1 store, 100 active products).</p>
        <label className="field">
          <span>Business name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} required autoFocus placeholder="Sharma Super Mart" />
        </label>
        <div className="grid2">
          <label className="field">
            <span>Currency</span>
            <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
              {CURRENCIES.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Timezone</span>
            <input value={timezone} onChange={(e) => setTimezone(e.target.value)} required />
          </label>
        </div>
        <label className="check">
          <input type="checkbox" checked={pricesIncludeTax} onChange={(e) => setPit(e.target.checked)} />
          Prices include tax (MRP / GST-inclusive pricing)
        </label>
        <label className="field">
          <span>First store name</span>
          <input value={storeName} onChange={(e) => setStoreName(e.target.value)} required />
        </label>
        <ErrorBanner error={create.error} />
        <div className="row">
          <button className="primary lg" disabled={create.isPending || !name.trim()}>
            {create.isPending ? "Creating…" : "Create business"}
          </button>
          <button type="button" className="link" onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
      </form>
    </div>
  );
}
