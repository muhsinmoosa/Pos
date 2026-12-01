import type { ModuleId } from "@pos/api-client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useAuth } from "../auth/AuthContext";
import { ErrorBanner } from "../components/Notices";
import { api } from "../lib/api";
import { localTimezone } from "../lib/format";
import { limitName, useModuleCatalog } from "../lib/moduleCatalog";
import { capitalize, locationWord, moduleById } from "../modules/registry";

const CURRENCIES = ["INR", "USD", "EUR", "GBP", "AED", "SAR", "SGD", "MYR", "IDR", "BDT", "LKR", "NPR", "PKR", "KES", "NGN", "ZAR", "AUD", "CAD"];

export function OnboardingPage() {
  const qc = useQueryClient();
  const { signOut } = useAuth();
  const catalog = useModuleCatalog();
  // Modules the server offers that this app has screens for.
  const choices = catalog.filter((m) => m.id !== "core" && moduleById(m.id));
  const [modules, setModules] = useState<ModuleId[]>([]);
  const [name, setName] = useState("");
  const [currency, setCurrency] = useState("INR");
  const [pricesIncludeTax, setPit] = useState(true);
  const [storeName, setStoreName] = useState("");
  const [timezone, setTimezone] = useState(localTimezone());
  const word = locationWord(modules);
  const defaultStoreName = `Main ${word}`;

  const create = useMutation({
    mutationFn: () =>
      api.createBusiness({
        name: name.trim(),
        modules,
        currency,
        pricesIncludeTax,
        storeName: storeName.trim() || defaultStoreName,
        timezone,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["me"] }),
  });

  const toggle = (id: ModuleId) => setModules((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  const freeLimits = catalog
    .filter((m) => m.id === "core" || modules.includes(m.id as ModuleId))
    .flatMap((m) => m.limits.map((l) => l.key));

  return (
    <div className="signin">
      <form
        className="signin-card wide"
        onSubmit={(e) => {
          e.preventDefault();
          if (modules.length) create.mutate();
        }}
      >
        <h1>Set up your business</h1>
        <h3>What kind of business?</h3>
        <p className="muted small">Pick one or more — a restaurant with a packaged-goods counter can use both. You can change this later in Settings.</p>
        <div className="module-choices">
          {choices.map((m) => {
            const app = moduleById(m.id)!;
            const on = modules.includes(m.id as ModuleId);
            return (
              <button
                type="button"
                key={m.id}
                className={`module-choice${on ? " active" : ""}`}
                aria-pressed={on}
                onClick={() => toggle(m.id as ModuleId)}
                data-testid={`choose-${m.id}`}
              >
                <span className="module-icon">{app.onboarding?.icon ?? "🧩"}</span>
                <strong>{app.onboarding?.title ?? m.name}</strong>
                <span className="muted small">{app.onboarding?.blurb ?? m.description}</span>
              </button>
            );
          })}
        </div>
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
          <span>First {word} name</span>
          <input value={storeName} onChange={(e) => setStoreName(e.target.value)} placeholder={defaultStoreName} />
        </label>
        <p className="muted small">
          You start on the Free plan
          {freeLimits.length > 0 && ` (limits on ${freeLimits.map((k) => limitName(k, catalog).toLowerCase()).join(", ")})`}.
          {" "}
          {capitalize(locationWord(modules, true))}, staff and more can be added in Settings.
        </p>
        <ErrorBanner error={create.error} />
        <div className="row">
          <button className="primary lg" disabled={create.isPending || !name.trim() || modules.length === 0}>
            {create.isPending ? "Creating…" : "Create business"}
          </button>
          {modules.length === 0 && <span className="muted small">Choose what kind of business first.</span>}
          <button type="button" className="link" onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
      </form>
    </div>
  );
}
