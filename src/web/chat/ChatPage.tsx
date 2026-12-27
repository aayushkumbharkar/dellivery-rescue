/**
 * Customer chat, opened from a signed link: /c#<token> (preferred: the fragment
 * is never sent to a server); /c/<token> is redirected to it. Everything shown about the order
 * comes from the server; the page itself never claims that anything succeeded.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { ChatView } from "../../shared/contracts/chat";
import type { Language } from "../../shared/contracts/domain";
import { AddressForm } from "./AddressForm";
import { getConversation, sendAddress, sendMessage, sendStop, type ChatResult } from "./api";
import { htmlLang, STRINGS, type ChatStrings } from "./strings";
import { readChatLocation } from "./token";
import "./chat.css";

const POLL_MS = 10_000;

/** Reads the token, first moving a /c/<token> address into the fragment form. */
function tokenFromLocation(): string {
  const { token, redirect } = readChatLocation(window.location.pathname, window.location.hash);
  if (redirect) window.history.replaceState(null, "", redirect);
  return token;
}

const browserLanguage = (): Language => (navigator.language.startsWith("hi") ? "hi" : navigator.language.startsWith("ta") ? "ta" : "en");

function errorText(t: ChatStrings, code: string): string {
  if (code === "LINK_EXPIRED") return t.errors.linkExpired;
  if (code === "LINK_INVALID" || code === "CONVERSATION_NOT_FOUND") return t.errors.linkInvalid;
  if (code === "CONVERSATION_BUSY") return t.errors.busy;
  if (code === "OPT_OUT_SAVED") return t.errors.optOutSaved;
  if (code === "TURN_SUPERSEDED") return t.errors.resend;
  return t.errors.generic;
}
const isLinkError = (code: string) => code === "LINK_EXPIRED" || code === "LINK_INVALID" || code === "CONVERSATION_NOT_FOUND";

/** Only https URLs become links (the payment link is the TMS value, rendered by the server). */
function linkify(text: string): ReactNode[] {
  return text.split(/(https:\/\/[^\s]+)/).map((part, i) =>
    part.startsWith("https://") ? (
      <a key={i} href={part} target="_blank" rel="noopener noreferrer">
        {part}
      </a>
    ) : (
      part
    ),
  );
}

export function ChatPage() {
  const [token, setToken] = useState(tokenFromLocation);
  useEffect(() => {
    const onHash = () => setToken(tokenFromLocation());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  // A different link is a different conversation: drop all state.
  return <Chat key={token} token={token} />;
}

function Chat({ token }: { token: string }) {
  const [view, setView] = useState<ChatView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fatal, setFatal] = useState<string | null>(token ? null : "LINK_INVALID");
  const [busy, setBusy] = useState(false);
  const [pendingText, setPendingText] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const inFlight = useRef(false);
  /** Bumped by every request; a slower, older response is ignored. */
  const sequence = useRef(0);
  const end = useRef<HTMLDivElement>(null);

  const apply = useCallback((r: ChatResult, seq: number): boolean => {
    if (seq !== sequence.current) return r.ok;
    if (r.ok) setView(r.view);
    else if (isLinkError(r.code)) setFatal(r.code);
    return r.ok;
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++sequence.current;
    const r = await getConversation(token);
    apply(r, seq);
    return r;
  }, [token, apply]);

  // Initial load, then poll: reminders and team messages arrive without a send.
  useEffect(() => {
    if (fatal) return;
    void refresh().then((r) => !r.ok && !isLinkError(r.code) && setError(r.code));
    const timer = window.setInterval(() => {
      if (!inFlight.current && document.visibilityState === "visible") void refresh();
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh, fatal]);

  const messageCount = view?.messages.length ?? 0;
  // Braces matter: newer browsers return a Promise here, which React would call as a cleanup.
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [messageCount, pendingText]);

  const act = async (request: () => Promise<ChatResult>, optimistic: string | null): Promise<boolean> => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    setPendingText(optimistic);
    const seq = ++sequence.current;
    const r = await request();
    const ok = apply(r, seq);
    if (!r.ok && !isLinkError(r.code)) {
      setError(r.code);
      await refresh(); // the server's history says what was actually recorded
    }
    setPendingText(null);
    setBusy(false);
    inFlight.current = false;
    return ok;
  };

  const say = async (text: string) => act(() => sendMessage(token, text, view?.readback ?? null), text);
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || busy) return;
    setDraft("");
    if (!(await say(text))) setDraft(text);
  };

  const language = view?.language ?? browserLanguage();
  const t = STRINGS[language];

  if (fatal) {
    return (
      <main className="chat" lang={htmlLang(language)}>
        <header className="chat-head">
          <h1>{t.title}</h1>
        </header>
        <p className="chat-error" role="alert">
          {errorText(t, fatal)}
        </p>
      </main>
    );
  }

  const stopped = view?.phase === "stopped";
  const fields = view?.addressFields ?? [];
  const showForm = fields.length > 0 && (formOpen || view!.addressExpected);

  return (
    <main className="chat" lang={htmlLang(language)}>
      <header className="chat-head">
        <h1>
          {view?.brand ? <span>{view.brand} · </span> : null}
          {t.title}
        </h1>
        {view && !stopped && (
          <button type="button" className="secondary" onClick={() => setConfirmStop(true)} disabled={busy}>
            {t.stop}
          </button>
        )}
      </header>
      {view?.demo && (
        <p className="chat-demo" lang="en">
          Demo: this shipment and its delivery system are simulated. Other visitors can see and change this chat in the demo console. Do not enter real
          customer details.
        </p>
      )}

      {confirmStop && !stopped && (
        <div className="chat-stop" role="group" aria-label={t.stopQuestion}>
          <p>{t.stopQuestion}</p>
          <div className="chat-row">
            <button type="button" disabled={busy} onClick={() => void act(() => sendStop(token), null).then((ok) => ok && setConfirmStop(false))}>
              {t.stopConfirm}
            </button>
            <button type="button" className="secondary" onClick={() => setConfirmStop(false)}>
              {t.cancel}
            </button>
          </div>
        </div>
      )}

      <div className="chat-log" role="log" aria-label={t.conversation} aria-live="polite">
        {!view && !error && <p>{t.loading}</p>}
        {view?.messages.map((m) => (
          <div key={m.id} className={`chat-msg ${m.from}`} data-from={m.from}>
            <span className="chat-who">{m.from === "customer" ? t.you : m.from === "team" ? t.team : t.support}</span>
            <p lang={htmlLang(m.language ?? view.language)}>{linkify(m.text)}</p>
          </div>
        ))}
        {pendingText !== null && (
          <div className="chat-msg customer pending">
            <span className="chat-who">{t.sending}</span>
            <p>{pendingText}</p>
          </div>
        )}
        <div ref={end} />
      </div>

      {view && t.status[view.phase] && (
        <p className={`chat-status ${view.phase}`} role="status" data-testid="chat-status" data-phase={view.phase}>
          {t.status[view.phase]}
        </p>
      )}
      {error && (
        <p className="chat-error" role="alert">
          {errorText(t, error)}
        </p>
      )}

      {view && !stopped && (
        <div className="chat-actions">
          {view.phase === "confirm" && (
            <div className="chat-row">
              <button type="button" disabled={busy} onClick={() => void say(t.yes)}>
                {t.yes}
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => void say(t.no)}>
                {t.no}
              </button>
            </div>
          )}
          {showForm ? (
            <AddressForm
              t={t}
              fields={fields}
              busy={busy}
              onCancel={view.addressExpected ? undefined : () => setFormOpen(false)}
              onSubmit={(a) => act(() => sendAddress(token, a), null).then((ok) => (ok && setFormOpen(false), ok))}
            />
          ) : (
            fields.length > 0 && (
              <button type="button" className="link" onClick={() => setFormOpen(true)}>
                {t.changeAddress}
              </button>
            )
          )}
          <form className="chat-composer" onSubmit={(e) => void onSubmit(e)}>
            <input value={draft} onChange={(e) => setDraft(e.target.value)} aria-label={t.message} placeholder={t.message} maxLength={4000} autoComplete="off" />
            <button type="submit" disabled={busy || !draft.trim()}>
              {t.send}
            </button>
          </form>
        </div>
      )}
    </main>
  );
}
