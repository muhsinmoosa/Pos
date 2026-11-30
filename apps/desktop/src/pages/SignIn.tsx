import { useAuth } from "../auth/AuthContext";
import { isElectron } from "../auth";
import { API_URL } from "../lib/api";

export function SignInPage() {
  const { signIn, busy, error } = useAuth();
  return (
    <div className="signin">
      <div className="signin-card">
        <div className="brand-mark">POS</div>
        <h1>Point of Sale</h1>
        <p className="muted">For supermarkets, hypermarkets and neighbourhood grocery stores.</p>
        <button className="primary xl" onClick={() => void signIn()} disabled={busy} autoFocus>
          {busy ? (isElectron ? "Continue in your browser…" : "Redirecting…") : "Sign in"}
        </button>
        {busy && isElectron && <p className="muted small">Finish signing in in the browser window that just opened.</p>}
        {error && <div className="banner error">{error}</div>}
        <p className="muted small">Server: {API_URL}</p>
      </div>
    </div>
  );
}
