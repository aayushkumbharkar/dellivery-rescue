/** Ops console (Stage 6). Self-contained: the app shell only has to render <ConsoleApp />. */
import { useEffect, useState, type FormEvent } from "react";
import { api, ApiError, type Operator } from "./api";
import { CaseDetail } from "./CaseDetail";
import { MetricsPanel } from "./MetricsPanel";
import { Queue } from "./Queue";
import { errorText, Problem, row } from "./ui";
import "./console.css";

export function ConsoleApp() {
  const [operator, setOperator] = useState<Operator | null | undefined>(undefined);
  const [tab, setTab] = useState<"queue" | "metrics">("queue");
  const [caseId, setCaseId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ operator: Operator }>("/me")
      .then((r) => setOperator(r.operator))
      .catch((e) => {
        setOperator(null);
        if (!(e instanceof ApiError && e.status === 401)) setError(errorText(e));
      });
  }, []);

  const login = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const accessKey = String(new FormData(ev.currentTarget).get("accessKey") ?? "").trim();
    api<{ operator: Operator }>("/login", { accessKey })
      .then((r) => {
        setOperator(r.operator);
        setError(null);
      })
      .catch((e) => setError(errorText(e)));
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
      {operator === null && (
        <form onSubmit={login} className="ops-login">
          <h2>Sign in</h2>
          <p>Enter the operator access key you were given. It starts with “drk_”.</p>
          <label>
            Access key <input type="password" name="accessKey" required autoComplete="current-password" />
          </label>
          <button type="submit">Sign in</button>
        </form>
      )}
      {operator && (
        <>
          <nav style={row}>
            <button type="button" aria-current={tab === "queue" ? "page" : undefined} onClick={() => (setTab("queue"), setCaseId(null))}>
              Queue
            </button>
            <button type="button" aria-current={tab === "metrics" ? "page" : undefined} onClick={() => (setTab("metrics"), setCaseId(null))}>
              Metrics
            </button>
            <span>
              {operator.displayName} ({operator.role})
            </span>
            <button type="button" onClick={logout}>
              Sign out
            </button>
          </nav>
          {operator.demo && (
            <p className="ops-demo">
              <strong>Demo with simulated data.</strong> “Verified” means checked on the simulated TMS. No real TMS or customer is involved.
            </p>
          )}
          {caseId ? <CaseDetail caseId={caseId} operator={operator} onBack={() => setCaseId(null)} /> : tab === "queue" ? <Queue onOpen={setCaseId} /> : <MetricsPanel />}
        </>
      )}
    </main>
  );
}
