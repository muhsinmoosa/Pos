import { useQueryClient } from "@tanstack/react-query";
import { HashRouter, Navigate, Route, Routes } from "react-router-dom";
import { useAuth } from "./auth/AuthContext";
import { Layout } from "./components/Layout";
import { errorMessage } from "./lib/api";
import { SessionProvider, useMeQuery, useSession } from "./lib/session";
import { InventoryPage } from "./pages/Inventory";
import { OnlineOrdersPage } from "./pages/OnlineOrders";
import { OnboardingPage } from "./pages/Onboarding";
import { ProductsPage } from "./pages/Products";
import { RegisterPage } from "./pages/Register";
import { ReportsPage } from "./pages/Reports";
import { SalesPage } from "./pages/Sales";
import { SettingsPage } from "./pages/Settings";
import { SignInPage } from "./pages/SignIn";

export function App() {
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
      <HashRouter>
        <Routes>
          <Route element={<Layout />}>
            <Route index element={<Navigate to="/register" replace />} />
            <Route path="register" element={<RegisterPage />} />
            <Route path="sales" element={<SalesPage />} />
            <Route path="online/*" element={<OnlineOrdersPage />} />
            <Route path="inventory" element={<Guard need="manager"><InventoryPage /></Guard>} />
            <Route path="reports" element={<Guard need="manager"><ReportsPage /></Guard>} />
            <Route path="products" element={<Guard need="admin"><ProductsPage /></Guard>} />
            <Route path="settings/*" element={<Guard need="admin"><SettingsPage /></Guard>} />
            <Route path="*" element={<Navigate to="/register" replace />} />
          </Route>
        </Routes>
      </HashRouter>
    </SessionProvider>
  );
}

function Guard({ need, children }: { need: "manager" | "admin"; children: JSX.Element }) {
  const { can } = useSession();
  return can[need] ? children : <Navigate to="/register" replace />;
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
