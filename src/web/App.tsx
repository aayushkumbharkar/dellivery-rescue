/**
 * Stage 1 web shell: a status page only. The customer chat (Stage 5) and the
 * Ops console (Stage 6) are not built yet, and this page does not pretend otherwise.
 */
import { useEffect, useState } from "react";
import { ChatPage } from "./chat/ChatPage";

interface Ready {
  ready: boolean;
  checks: { database: boolean; config: boolean };
  missing_or_invalid_config: string[];
  eval_api_enabled: boolean;
}

export function App() {
  // Customer chat (signed link). Everything else is the status page.
  const path = window.location.pathname;
  return path === "/c" || path.startsWith("/c/") ? <ChatPage /> : <StatusPage />;
}

function StatusPage() {
  const [health, setHealth] = useState<string>("checking…");
  const [ready, setReady] = useState<Ready | null>(null);

  useEffect(() => {
    fetch("/api/health")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((b: { status: string }) => setHealth(b.status))
      .catch(() => setHealth("unreachable"));
    fetch("/api/ready")
      .then((r) => r.json() as Promise<Ready>)
      .then(setReady)
      .catch(() => setReady(null));
  }, []);

  return (
    <main style={{ fontFamily: "system-ui, sans-serif", maxWidth: 640, margin: "3rem auto", padding: "0 1rem", lineHeight: 1.5 }}>
      <h1>Dellivery Rescue</h1>
      <p>Failed-delivery (NDR) resolution. Stage 1: foundation only.</p>
      <dl>
        <dt>API health</dt>
        <dd data-testid="health">{health}</dd>
        <dt>Ready</dt>
        <dd data-testid="ready">{ready ? (ready.ready ? "yes" : "no") : "unknown"}</dd>
        {ready && ready.missing_or_invalid_config.length > 0 && (
          <>
            <dt>Missing or invalid configuration</dt>
            <dd>{ready.missing_or_invalid_config.join(", ")}</dd>
          </>
        )}
        <dt>Evaluator API</dt>
        <dd>{ready ? (ready.eval_api_enabled ? "enabled (not implemented in Stage 1)" : "disabled") : "unknown"}</dd>
      </dl>
      <p>Not built yet: customer chat (Stage 5), Ops console (Stage 6).</p>
    </main>
  );
}
