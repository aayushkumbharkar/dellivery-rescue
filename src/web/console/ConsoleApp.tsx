/** Ops console (Stage 6). Self-contained: the app shell only has to render <ConsoleApp />. */
import { useEffect, useState, type FormEvent } from "react";
import { api, ApiError, DEMO_NOTICE, enterDemo, type Operator } from "./api";
import { CaseDetail } from "./CaseDetail";
import { MetricsPanel } from "./MetricsPanel";
import { Queue } from "./Queue";
import { errorText, Problem, row } from "./ui";
import "./console.css";

/** `operatorLogin`: the access-key sign-in route. Without it, a visitor without a session is offered only the demo. */
export function ConsoleApp({ operatorLogin = false }: { operatorLogin?: boolean }) {
  const [operator, setOperator] = useState<Operator | null | undefined>(undefined);
  const [tab, setTab] = useState<"queue" | "metrics">("queue");
  const [caseId, setCaseId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [entering, setEntering] = useState(false);

  useEffect(() => {
    api<{ operator: Operator }>("/me")
      .then((r) => setOperator(r.operator))
      .catch((e) => {
        setOperator(null);
        if (!(e instanceof ApiError && e.status === 401)) setError(errorText(e));
      });
  }, []);

  // A demo guest who opens the operator route can still sign in as an operator.
  const signedIn = operator && !(operatorLogin && operator.guest) ? operator : null;
  const signedOut = operator !== undefined && !signedIn;

  const login = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const accessKey = String(new FormData(ev.currentTarget).get("accessKey") ?? "").trim();
    api("/login", { accessKey })
      .then(() => window.location.replace("/console"))
      .catch((e) => setError(errorText(e)));
  };
  const openDemo = () => {
    setEntering(true);
    enterDemo()
      .then((o) => {
        setOperator(o);
        setError(null);
      })
      .catch((e) => setError(errorText(e)))
      .finally(() => setEntering(false));
  };
  const logout = () => {
    void api("/logout", {}).finally(() => {
      setOperator(null);
      setCaseId(null);
    });
  };

  return (
    <main className="ops">
      <header className="ops-top">
        <h1>Ops console</h1>
        <a href="/">Dellivery Rescue home</a>
      </header>
      <Problem text={error} />
      {operator === undefined && <p>Loading…</p>}
      {signedOut && !operatorLogin && (
        <div className="ops-login">
          <h2>Try the demo</h2>
          <p>{DEMO_NOTICE}</p>
          <button type="button" className="ops-primary" onClick={openDemo} disabled={entering}>
            {entering ? "Opening…" : "Open demo console"}
          </button>
        </div>
      )}
      {signedOut && operatorLogin && (
        <form onSubmit={login} className="ops-login">
          <h2>Operator sign in</h2>
          <p>Enter the operator access key you were given. It starts with “drk_”.</p>
          <label>
            Access key <input type="password" name="accessKey" required autoComplete="current-password" />
          </label>
          <button type="submit">Sign in</button>
        </form>
      )}
      {signedIn && (
        <>
          <nav style={row}>
            <button type="button" aria-current={tab === "queue" ? "page" : undefined} onClick={() => (setTab("queue"), setCaseId(null))}>
              Queue
            </button>
            <button type="button" aria-current={tab === "metrics" ? "page" : undefined} onClick={() => (setTab("metrics"), setCaseId(null))}>
              Metrics
            </button>
            <span>
              {signedIn.displayName} ({signedIn.role}){signedIn.guest ? ", session ends 2 hours after it started" : ""}
            </span>
            <button type="button" onClick={logout}>
              Sign out
            </button>
          </nav>
          {signedIn.demo && (
            <p className="ops-demo">
              <strong>{DEMO_NOTICE}</strong> “Verified” means checked on the simulated TMS. No real TMS or customer is involved.
            </p>
          )}
          {caseId ? <CaseDetail caseId={caseId} operator={signedIn} onBack={() => setCaseId(null)} /> : tab === "queue" ? <Queue onOpen={setCaseId} /> : <MetricsPanel />}
        </>
      )}
    </main>
  );
}
