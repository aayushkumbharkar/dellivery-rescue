import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api, type CaseView, type Conversation, type Operator } from "./api";
import { createRequestIds } from "./request-id";
import { box, cell, errorText, Problem, row, when } from "./ui";

/** Customer replies arrive without a click, as on the customer's own page. */
const POLL_MS = 10_000;

const field = (f: FormData, name: string) => String(f.get(name) ?? "").trim();

const FREQUENCY = { unclear: "wants fewer messages", daily: "at most one message a day", weekly: "at most one message a week", important_only: "only important messages" } as const;

export function CaseDetail({ caseId, operator, onBack }: { caseId: string; operator: Operator; onBack: () => void }) {
  const [view, setView] = useState<CaseView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [once] = useState(createRequestIds);
  const [link, setLink] = useState<{ url: string; expiresAt: number } | null>(null);
  /** Bumped by every operator request; a poll that started before it is ignored. */
  const sequence = useRef(0);

  const load = useCallback(async () => {
    setView(await api<CaseView>(`/cases/${caseId}`));
  }, [caseId]);
  useEffect(() => {
    load().catch((e) => setError(errorText(e)));
  }, [load]);

  // Only the masked view is polled: a refresh would silently hide details that were just revealed.
  const masked = view?.customer.masked ?? false;
  useEffect(() => {
    if (!masked || busy) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      const seq = sequence.current;
      api<CaseView>(`/cases/${caseId}`).then((v) => seq === sequence.current && setView(v), () => undefined); // the next poll retries
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [caseId, masked, busy]);

  /** Runs one operator request, then re-reads the case so the screen only shows what the API returns. */
  const run = async (work: () => Promise<string | null>) => {
    sequence.current++;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setNotice(await work());
      await load();
    } catch (e) {
      setError(errorText(e));
      await load().catch(() => undefined); // a refused request may still have changed the case (an opt-out)
    } finally {
      setBusy(false);
    }
  };

  const reveal = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const reason = field(new FormData(ev.currentTarget), "reason");
    sequence.current++;
    api<CaseView>(`/cases/${caseId}/reveal`, { reason })
      .then(setView)
      .catch((e) => setError(errorText(e)));
  };

  const act = (action: Record<string, unknown>) =>
    run(async () => {
      const r = await once(JSON.stringify(action), (requestId) => api<{ outcome: string; code: string | null; unresolved: boolean }>(`/cases/${caseId}/actions`, { requestId, action }));
      if (r.outcome === "verified") return operator.demo ? "Verified on the simulated TMS." : "Verified on the TMS.";
      if (r.unresolved) return `Not confirmed yet${r.code ? ` (${r.code})` : ""}: it may still go through. It is checked again automatically; do not tell the customer it is done or that it failed.`;
      return `Not done: ${r.outcome}${r.code ? ` (${r.code})` : ""}. Do not tell the customer it is done.`;
    });

  if (!view) {
    return (
      <section>
        <button type="button" onClick={onBack}>
          Back to queue
        </button>
        <Problem text={error} />
      </section>
    );
  }
  const { case: kase, shipment, customer } = view;
  const latest: Conversation | undefined = view.conversations[view.conversations.length - 1];
  const mine = latest?.state === "human_takeover" && latest.takeoverBy === operator.id;

  return (
    <section>
      <div style={row}>
        <button type="button" onClick={onBack}>
          Back to queue
        </button>
        <button type="button" onClick={() => run(async () => null)} disabled={busy}>
          Refresh
        </button>
      </div>
      <h2>
        {kase.awb} · {kase.brand}
      </h2>
      <Problem text={error} />
      {notice && <p role="status">{notice}</p>}

      <div style={box}>
        <p>
          {kase.reason}, attempt {kase.attemptNo}, attempted {kase.attemptedAt}. Case: {kase.status}
          {kase.outcome ? ` (${kase.outcome})` : ""}
          {kase.eligibilityCode ? ` · ${kase.eligibilityCode}` : ""}
        </p>
        <p>
          Shipment: {shipment.status} · {shipment.paymentMode ?? "—"} · next attempt {shipment.nextAttempt ? `${shipment.nextAttempt.date} ${shipment.nextAttempt.slot}` : "none"}
          {shipment.optedOut ? (shipment.optOutScope === "shipment" ? " · opted out (this shipment only)" : " · opted out") : ""}
          {shipment.contact.noCalls ? ` · no phone calls${shipment.contact.noCallsUntil ? ` before ${when(shipment.contact.noCallsUntil)}` : ""}` : ""}
          {shipment.contact.held ? ` · no messages ${shipment.contact.holdUntil ? `before ${when(shipment.contact.holdUntil)}` : "until the customer says when"}` : ""}
          {shipment.contact.noChannels.length > 0 ? ` · not by ${shipment.contact.noChannels.join(", ")}` : ""}
          {shipment.contact.frequency ? ` · ${FREQUENCY[shipment.contact.frequency]}` : ""} · last read {when(shipment.lastReadAt)}
        </p>
        <p>
          Customer{customer.masked ? " (masked)" : " (revealed; this access is audited)"}: {customer.name ?? "—"} · {customer.phone ?? "—"} ·{" "}
          {customer.address ? [customer.address.line1, customer.address.landmark, customer.address.city, customer.address.pincode].filter(Boolean).join(", ") : "—"}
        </p>
        {customer.masked && operator.role !== "ops_agent" && (
          <form onSubmit={reveal} style={row}>
            <select name="reason" aria-label="Reason for reveal">
              <option value="customer_callback">Customer callback</option>
              <option value="address_correction">Address correction</option>
              <option value="complaint">Complaint</option>
              <option value="quality_review">Quality review</option>
            </select>
            <button type="submit">Reveal personal details</button>
          </form>
        )}
      </div>

      {operator.role !== "ops_agent" && (
        <div style={box}>
          <h3>Customer chat link</h3>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setLink(null);
              void run(async () => {
                const r = await api<{ path: string; expiresAt: number; started: boolean }>(`/cases/${caseId}/chat`, {});
                setLink({ url: `${window.location.origin}${r.path}`, expiresAt: r.expiresAt });
                return r.started ? "Chat started. Send the link to the customer yourself: no SMS or WhatsApp is sent." : "New link for the existing chat.";
              });
            }}
          >
            {latest ? "Create chat link" : "Start chat and create link"}
          </button>
          {link && (
            <>
              <div style={row}>
                <input readOnly value={link.url} aria-label="Customer chat link" style={{ minWidth: "24rem" }} onFocus={(ev) => ev.currentTarget.select()} />
                <button type="button" onClick={() => void navigator.clipboard.writeText(link.url).then(() => setNotice("Link copied."), () => setError("Could not copy; select the link instead."))}>
                  Copy link
                </button>
              </div>
              <p>Valid until {when(link.expiresAt)}. Anyone with this link can read the chat and answer as the customer: send it to the customer only.</p>
            </>
          )}
        </div>
      )}

      {view.conversations.map((c) => (
        <div key={c.id} style={box}>
          <h3>
            Conversation: {c.state} ({c.channel}, {c.language}; reminder {c.reminderStatus}; confirmation {c.confirmationStatus})
          </h3>
          <p>Collected: {Object.entries(c.collectedFields).filter(([, v]) => v).map(([k, v]) => `${k}=${String(v)}`).join(", ") || "nothing yet"}</p>
          <ul className="ops-messages">
            {c.messages.map((m) => (
              <li key={m.id} data-sender={m.sender}>
                <strong>{m.sender}</strong> <small>{when(m.at)}</small>: {m.text}
              </li>
            ))}
          </ul>
        </div>
      ))}

      {latest && (
        <div style={box} className="ops-forms">
          <h3>Human takeover</h3>
          <p>{mine ? "You are answering this customer. The agent stays silent until you release the chat." : "Take over to answer the customer yourself. The agent then stays silent."}</p>
          <div style={row}>
            {!mine && (
              <button type="button" disabled={busy} onClick={() => run(async () => (await api(`/conversations/${latest.id}/takeover`, {}), "You have the conversation."))}>
                Take over
              </button>
            )}
            {mine && (
              <button type="button" disabled={busy} onClick={() => run(async () => (await api(`/conversations/${latest.id}/release`, {}), "Released."))}>
                Release
              </button>
            )}
          </div>
          {mine && (
            <form
              style={row}
              onSubmit={(ev) => {
                ev.preventDefault();
                const form = ev.currentTarget;
                const text = field(new FormData(form), "text");
                void run(async () => {
                  await once(`${latest.id}|${text}`, (requestId) => api(`/conversations/${latest.id}/messages`, { requestId, text }));
                  form.reset();
                  return "Saved to the conversation. No SMS or WhatsApp is sent.";
                });
              }}
            >
              <input name="text" required placeholder="Write to the customer" aria-label="Message to the customer" style={{ minWidth: "24rem" }} />
              <button type="submit" disabled={busy}>
                Send
              </button>
            </form>
          )}
        </div>
      )}

      <div style={box} className="ops-forms">
        <h3>Actions</h3>
        <form
          style={row}
          onSubmit={(ev) => {
            ev.preventDefault();
            const f = new FormData(ev.currentTarget);
            void act({ type: "reattempt", date: field(f, "date"), slot: field(f, "slot") });
          }}
        >
          <input type="date" name="date" required aria-label="Reattempt date" />
          <select name="slot" aria-label="Slot">
            <option value="morning">morning</option>
            <option value="afternoon">afternoon</option>
            <option value="evening">evening</option>
          </select>
          <button type="submit" disabled={busy}>
            Book reattempt
          </button>
        </form>
        <form
          style={row}
          onSubmit={(ev) => {
            ev.preventDefault();
            const f = new FormData(ev.currentTarget);
            void act({ type: "address_update", line1: field(f, "line1"), landmark: field(f, "landmark"), city: field(f, "city"), pincode: field(f, "pincode") });
          }}
        >
          <input name="line1" required placeholder="Address line" />
          <input name="landmark" required placeholder="Landmark" />
          <input name="city" required placeholder="City" />
          <input name="pincode" required pattern="\d{6}" placeholder="Pincode" />
          <button type="submit" disabled={busy}>
            Update address
          </button>
        </form>
        <div style={row}>
          <button type="button" disabled={busy} onClick={() => void act({ type: "payment_mode" })}>
            Switch to prepaid
          </button>
          <button type="button" disabled={busy} onClick={() => window.confirm("Opt this customer out? Nothing more will be sent.") && void act({ type: "opt_out" })}>
            Opt out
          </button>
        </div>
        <form
          style={row}
          onSubmit={(ev) => {
            ev.preventDefault();
            const reason = field(new FormData(ev.currentTarget), "reason");
            if (window.confirm("Return to origin is final. Continue?")) void act({ type: "rto", reason, confirm: true });
          }}
        >
          <select name="reason" aria-label="RTO reason">
            <option value="not_wanted">No longer wanted</option>
            <option value="not_ordered">Not ordered</option>
            <option value="unreachable">Unreachable</option>
          </select>
          <button type="submit" disabled={busy}>
            Return to origin
          </button>
        </form>
      </div>

      <div style={box}>
        <h3>Action ledger</h3>
        <table style={{ borderCollapse: "collapse" }}>
          <tbody>
            {view.actions.map((a) => (
              <tr key={a.id}>
                <td style={cell}>{when(a.createdAt)}</td>
                <td style={cell}>{a.actionType}</td>
                <td style={cell}>{a.status}</td>
                <td style={cell}>{a.createdBy}</td>
                <td style={cell}>{a.date ? `${a.date} ${a.slot ?? ""}` : ""}</td>
                <td style={cell}>{a.errorCode ?? a.reviewReason ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {view.actions.length === 0 && <p>No writes yet.</p>}
      </div>

      <div style={box}>
        <h3>Shipment timeline</h3>
        <ol>
          {view.timeline.map((e, i) => (
            <li key={i}>
              <small>{when(e.at)}</small> <strong>{e.eventType}</strong> by {e.actor} <small>{Object.entries(e.detail).filter(([, v]) => v !== null).map(([k, v]) => `${k}=${String(v)}`).join(" ")}</small>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
