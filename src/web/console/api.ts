/** Typed client for /api/console/*. The session is an HttpOnly cookie; the UI never sees it. */
export interface Operator {
  id: string;
  displayName: string;
  role: "ops_agent" | "ops_lead" | "admin";
  /** The public demo: every shipment and TMS answer is simulated. */
  demo?: boolean;
  /** A temporary demo visitor, signed in without a key. */
  guest?: boolean;
}
export interface CaseRow {
  id: string;
  awb: string;
  brand: string;
  reason: string;
  status: string;
  outcome: string | null;
  attemptNo: number;
  language: string | null;
  conversationState: string | null;
  escalated: boolean;
  optedOut: boolean;
  updatedAt: number;
}
export interface Conversation {
  id: string;
  channel: string;
  state: string;
  language: string;
  takeoverBy: string | null;
  reminderStatus: string;
  confirmationStatus: string;
  collectedFields: Record<string, unknown>;
  messages: { id: string; direction: string; sender: string; at: number; text: string }[];
}
export interface CaseView {
  case: { id: string; awb: string; brand: string; reason: string; status: string; outcome: string | null; attemptNo: number; attemptedAt: string; eligibilityCode: string | null };
  shipment: { status: string; paymentMode: string | null; codAmount: number | null; nextAttempt: { date: string; slot: string } | null; optedOut: boolean; optOutScope: "contact" | "shipment" | null; contact: { noCalls: boolean; noCallsUntil: number | null; held: boolean; holdUntil: number | null; noChannels: string[]; frequency: "unclear" | "daily" | "weekly" | "important_only" | null }; lastReadAt: number | null };
  customer: { masked: boolean; name: string | null; phone: string | null; address: { line1: string | null; landmark: string | null; city: string | null; pincode: string | null } | null };
  conversations: Conversation[];
  actions: { id: string; actionType: string; status: string; createdBy: string; attempts: number; errorCode: string | null; reviewReason: string | null; date: string | null; slot: string | null; createdAt: number }[];
  timeline: { eventType: string; actor: string; detail: Record<string, unknown>; at: number }[];
}
interface Distribution {
  count: number;
  median: number | null;
  p90: number | null;
}
export interface Metrics {
  cases: number;
  contactAttempted: number;
  contactConfirmed: number;
  engaged: number;
  resolved: number;
  reattemptScheduled: number;
  rescued: { value: number | null; status: string; note: string };
  rescueRate: number | null;
  reattemptSuccess: { rescued: number | null; due: number; rate: number | null };
  rto: { verifiedByUs: number; reportedByTms: number; shareOfCases: number | null };
  optOuts: { suppressed: number; tmsVerified: number };
  escalations: { cases: number; byTrigger: Record<string, number> };
  timeToFirstContactMs: Distribution;
  resolutionTimeMs: Distribution;
  cost: { totalMicroUsd: number; perUnitMicroUsd: number | null; unit: string } | null;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const DEMO_NOTICE =
  "Demo environment: other visitors may see and change the same synthetic cases and conversations. Do not enter real customer details.";

/** Starts (or keeps) a demo session. The browser receives only the HttpOnly cookie. */
export const enterDemo = () => api<{ operator: Operator }>("/guest", {}).then((r) => r.operator);

export async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/console${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json = (await res.json().catch(() => null)) as { error?: { code: string; message: string } } | null;
  if (!res.ok) throw new ApiError(res.status, json?.error?.code ?? "ERROR", json?.error?.message ?? `Request failed (${res.status})`);
  return json as T;
}
