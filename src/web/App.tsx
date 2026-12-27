/**
 * Web shell: the customer chat (signed link, /c), the Ops console (/console) and a status page.
 */
import { useEffect, useState } from "react";
import { ChatPage } from "./chat/ChatPage";
import { ConsoleApp } from "./console/ConsoleApp";

interface Ready {
  ready: boolean;
  checks: { database: boolean; config: boolean };
  missing_or_invalid_config: string[];
  eval_api_enabled: boolean;
}

export function App() {
  // Customer chat (signed link) and Ops console (operator session). Everything else is the status page.
  const path = window.location.pathname;
  if (path === "/c" || path.startsWith("/c/")) return <ChatPage />;
  if (path === "/console" || path.startsWith("/console/")) return <ConsoleApp />;
  return <StatusPage />;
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
      <p>Failed-delivery (NDR) resolution.</p>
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
        <dd>{ready ? (ready.eval_api_enabled ? "enabled" : "disabled") : "unknown"}</dd>
      </dl>
      <p>Customer chat opens from a signed link. Operators sign in at <a href="/console">/console</a>.</p>
    </main>
  );
}
