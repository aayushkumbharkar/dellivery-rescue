/** Public home page: what the product does, a live synthetic chat, and the way into the Ops console. */
import { useEffect, useState, type FormEvent } from "react";
import { DEMO_NOTICE, enterDemo } from "../console/api";
import "./landing.css";

const REASONS: [code: string, label: string][] = [
  ["CUSTOMER_NOT_REACHABLE", "Nobody answered the door"],
  ["ADDRESS_ISSUE", "The address was not found"],
  ["FUTURE_DELIVERY_REQUESTED", "Customer asked for another day"],
  ["CUSTOMER_REFUSED", "Customer refused the parcel"],
  ["COD_NOT_READY", "Cash was not ready"],
];
const LANGUAGES: [code: string, label: string, lang: string][] = [
  ["en", "English", "en"],
  ["hi", "हिन्दी", "hi"],
  ["hinglish", "Hinglish", "hi-Latn"],
  ["ta", "தமிழ்", "ta"],
];
/** What a customer might say, so a visitor has something to try. */
const TRY: Record<string, string> = {
  CUSTOMER_NOT_REACHABLE: "Ask for a day and a time, such as “tomorrow evening”.",
  ADDRESS_ISSUE: "Fill in a corrected address with a landmark and pincode.",
  FUTURE_DELIVERY_REQUESTED: "Pick a day within the next three days.",
  CUSTOMER_REFUSED: "Say you do not want it, or change your mind and rebook.",
  COD_NOT_READY: "Ask to pay online instead.",
};

export function LandingPage() {
  const [reason, setReason] = useState(REASONS[0]![0]);
  const [language, setLanguage] = useState("en");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [entering, setEntering] = useState(false);
  const [consoleError, setConsoleError] = useState<string | null>(null);

  const openConsole = () => {
    setEntering(true);
    setConsoleError(null);
    enterDemo()
      .then(() => window.location.assign("/console"))
      .catch((e: unknown) => {
        setConsoleError(e instanceof Error ? e.message : "The demo console could not be opened. Try again.");
        setEntering(false);
      });
  };

  const start = async (ev: FormEvent) => {
    ev.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/demo/chats", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason, language }) });
      const body = (await res.json().catch(() => null)) as { path?: string; error?: { message: string } } | null;
      if (!res.ok || !body?.path) throw new Error(body?.error?.message ?? "The demo chat could not be started. Try again.");
      window.location.assign(body.path);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The demo chat could not be started. Try again.");
      setBusy(false);
    }
  };

  return (
    <div className="lp">
      <header className="lp-top">
        <strong>Dellivery Rescue</strong>
        <nav aria-label="Main">
          <a href="#how">How it works</a>
          <a href="#chat">Customer chat</a>
          <a href="/console">Ops console</a>
          <a href="https://github.com/aayushkumbharkar/dellivery-rescue">Source code</a>
        </nav>
      </header>

      <main>
        <section className="lp-hero">
          <div className="lp-pitch">
            <h1>Dellivery Rescue turns a failed delivery into a booked one</h1>
            <p>
              When a courier leaves without delivering, the customer gets a short chat in their own language. They agree a new day, fix the address or
              switch to online payment. Nothing changes until they say yes.
            </p>
            <p>
              <button type="button" className="lp-button lp-button-dark" onClick={openConsole} disabled={entering}>
                {entering ? "Opening…" : "Open demo console"}
              </button>
            </p>
            {consoleError && <p role="alert">{consoleError}</p>}
            <p className="lp-quiet">No sign-in needed. {DEMO_NOTICE}</p>
          </div>

          <form className="lp-slip" id="chat" onSubmit={start} aria-labelledby="slip-title">
            <div className="lp-slip-head">
              <h2 id="slip-title">Sorry we missed you</h2>
              <span>Attempt 1 failed</span>
            </div>
            <fieldset>
              <legend>What went wrong?</legend>
              {REASONS.map(([code, label]) => (
                <label key={code} className="lp-tick">
                  <input type="radio" name="reason" value={code} checked={reason === code} onChange={() => setReason(code)} />
                  {label}
                </label>
              ))}
            </fieldset>
            <fieldset className="lp-langs">
              <legend>Customer’s language</legend>
              {LANGUAGES.map(([code, label, lang]) => (
                <label key={code} lang={lang}>
                  <input type="radio" name="language" value={code} checked={language === code} onChange={() => setLanguage(code)} />
                  <span>{label}</span>
                </label>
              ))}
            </fieldset>
            <p className="lp-try">{TRY[reason]}</p>
            <button type="submit" className="lp-button" disabled={busy}>
              {busy ? "Opening chat…" : "Open customer chat"}
            </button>
            {error && <p role="alert">{error}</p>}
            <p className="lp-quiet">Creates a new synthetic shipment. No real customer or courier system is involved.</p>
          </form>
        </section>

        <section className="lp-steps" id="how">
          <h2>What happens in a rescue</h2>
          <ol>
            <li>
              <h3>Ask</h3>
              <p>The chat opens with the reason the delivery failed and asks only for what is missing.</p>
            </li>
            <li>
              <h3>Read back</h3>
              <p>It repeats the plan as one yes-or-no question. Until the customer confirms, no change is sent.</p>
            </li>
            <li>
              <h3>Book and check</h3>
              <p>The change is written once, then read again. The customer hears “done” only after that check.</p>
            </li>
            <li>
              <h3>Hand over</h3>
              <p>Unclear cases go to a person, who can take over the same chat from the Ops console.</p>
            </li>
          </ol>
        </section>

        <section className="lp-ops">
          <div>
            <h2>For the operations team</h2>
            <p>The console shows every failed delivery, what the customer said and what was changed.</p>
            <a className="lp-button lp-button-dark" href="/console">
              Open the Ops console
            </a>
          </div>
          <ul>
            <li>Filter cases by brand, reason, status, language or date.</li>
            <li>Open a case to read its conversation, its changes and its timeline.</li>
            <li>Take over a chat, reply to the customer, then hand it back.</li>
            <li>See resolved, escalated and opted-out counts under Metrics.</li>
          </ul>
        </section>
      </main>

      <footer className="lp-foot">
        <p>This demo uses synthetic shipments, a simulated courier system and a rule-based stand-in for the language model.</p>
        <ServiceStatus />
      </footer>
    </div>
  );
}

function ServiceStatus() {
  const [health, setHealth] = useState("checking…");
  const [ready, setReady] = useState("checking…");
  useEffect(() => {
    fetch("/api/health")
      .then((r) => (r.ok ? (r.json() as Promise<{ status: string }>) : Promise.reject(new Error(String(r.status)))))
      .then((b) => setHealth(b.status))
      .catch(() => setHealth("unreachable"));
    fetch("/api/ready")
      .then((r) => r.json() as Promise<{ ready: boolean }>)
      .then((b) => setReady(b.ready ? "yes" : "no"))
      .catch(() => setReady("unknown"));
  }, []);
  return (
    <p>
      Service status: <span data-testid="health">{health}</span>. Ready: <span data-testid="ready">{ready}</span>.
    </p>
  );
}
