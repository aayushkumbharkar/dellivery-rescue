import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, type CaseView, type Conversation, type Operator } from "./api";
import { createRequestIds } from "./request-id";
import { box, cell, errorText, Problem, row, when } from "./ui";

const field = (f: FormData, name: string) => String(f.get(name) ?? "").trim();

export function CaseDetail({ caseId, operator, onBack }: { caseId: string; operator: Operator; onBack: () => void }) {
  const [view, setView] = useState<CaseView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [once] = useState(createRequestIds);

  const load = useCallback(async () => {
    setView(await api<CaseView>(`/cases/${caseId}`));
  }, [caseId]);
  useEffect(() => {
    load().catch((e) => setError(errorText(e)));
  }, [load]);

  /** Runs one operator request, then re-reads the case so the screen only shows what the API returns. */
  const run = async (work: () => Promise<string | null>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setNotice(await work());
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const reveal = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const reason = field(new FormData(ev.currentTarget), "reason");
    api<CaseView>(`/cases/${caseId}/reveal`, { reason })
      .then(setView)
      .catch((e) => setError(errorText(e)));
  };

  const act = (action: Record<string, unknown>) =>
    run(async () => {
      const r = await once(JSON.stringify(action), (requestId) => api<{ outcome: string; code: string | null }>(`/cases/${caseId}/actions`, { requestId, action }));
      return r.outcome === "verified" ? "Verified on the TMS." : `Not done: ${r.outcome}${r.code ? ` (${r.code})` : ""}. Do not tell the customer it is done.`;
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
          {shipment.optedOut ? " · opted out" : ""} · last read {when(shipment.lastReadAt)}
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

      {view.conversations.map((c) => (
        <div key={c.id} style={box}>
          <h3>
            Conversation: {c.state} ({c.channel}, {c.language}; reminder {c.reminderStatus}; confirmation {c.confirmationStatus})
          </h3>
          <p>Collected: {Object.entries(c.collectedFields).filter(([, v]) => v).map(([k, v]) => `${k}=${String(v)}`).join(", ") || "nothing yet"}</p>
          <ul>
            {c.messages.map((m) => (
              <li key={m.id}>
                <strong>{m.sender}</strong> <small>{when(m.at)}</small>: {m.text}
              </li>
            ))}
          </ul>
        </div>
      ))}

      {latest && (
        <div style={box}>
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
              <input name="text" required aria-label="Message to the customer" style={{ minWidth: "24rem" }} />
              <button type="submit" disabled={busy}>
                Send
              </button>
            </form>
          )}
        </div>
      )}

      <div style={box}>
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
