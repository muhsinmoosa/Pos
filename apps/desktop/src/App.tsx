import { useQueryClient } from "@tanstack/react-query";
import { HashRouter, Navigate, Route, Routes } from "react-router-dom";
import { useAuth } from "./auth/AuthContext";
import { Layout } from "./components/Layout";
import { errorMessage } from "./lib/api";
import { SessionProvider, useMeQuery, useSession } from "./lib/session";
import { ApprovalProvider } from "./lib/approval";
import { visiblePages } from "./modules/registry";
import { visibleCorePages } from "./pages/core";
import { CustomerDisplayPage } from "./pages/CustomerDisplay";
import { OnboardingPage } from "./pages/Onboarding";
import { SettingsPage } from "./pages/Settings";
import { SignInPage } from "./pages/SignIn";

export function App() {
  // The customer display window shows the cart only: no sign-in, no shell.
  if (window.location.hash.startsWith("#/customer-display")) return <CustomerDisplayPage />;
  return <SignedInApp />;
}

function SignedInApp() {
  const { status, offline } = useAuth();
  const me = useMeQuery(status === "signedIn" && !offline);

  if (status === "loading") return <Splash text="Starting…" />;
  if (status === "signedOut") return <SignInPage />;
  if (!me.data) {
    if (me.error) return <Splash text={errorMessage(me.error)} retry={() => void me.refetch()} />;
    return <Splash text={offline ? "Offline and no cached data. Connect to sign in." : "Loading your account…"} />;
  }
  if (me.data.businesses.length === 0 && me.data.stores.length === 0) return <OnboardingPage />;

  return (
    <SessionProvider me={me.data}>
      <ApprovalProvider>
        <HashRouter>
          <AppRoutes />
        </HashRouter>
      </ApprovalProvider>
    </SessionProvider>
  );
}

/** Routes of the turned-on modules the user's roles allow (see modules/registry.ts), plus the core's pages and Settings. */
function AppRoutes() {
  const { modules, can } = useSession();
  const pages = visiblePages(modules, can);
  const core = visibleCorePages(can);
  // Owners land on the dashboard (sales today and alerts); everyone else on their first screen.
  const home = can.admin
    ? "dashboard"
    : (pages.find((p) => p.nav)?.path.replace(/\/\*$/, "") ?? core.find((p) => p.path !== "dashboard")?.path ?? null);
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={home ? <Navigate to={`/${home}`} replace /> : <NoAccess />} />
        {pages.map((p) => (
          <Route key={`${p.module.id}:${p.path}`} path={p.path} element={p.element} />
        ))}
        {core.map((p) => (
          <Route key={`core:${p.path}`} path={p.path} element={p.element} />
        ))}
        {can.manager && <Route path="settings/*" element={<SettingsPage />} />}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}

function NoAccess() {
  return (
    <div className="empty">
      Nothing to show here yet. Ask your manager to give you a role in this location, or to turn on the module you need.
    </div>
  );
}

function Splash({ text, retry }: { text: string; retry?: () => void }) {
  const { signOut } = useAuth();
  const qc = useQueryClient();
  return (
    <div className="splash">
      <div className="brand-mark">POS</div>
      <p>{text}</p>
      {retry && (
        <div className="row">
          <button className="primary" onClick={retry}>
            Retry
          </button>
          <button
            onClick={() => {
              qc.clear();
              void signOut();
            }}
          >
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}
