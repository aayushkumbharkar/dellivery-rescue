/**
 * Last-line outbound guard for ANY external AI request body. Fails closed:
 * if anything sensitive-looking remains, the request is not sent.
 */
export class PrivacyBoundaryError extends Error {
  readonly code = "PRIVACY_BOUNDARY_BLOCKED";
  constructor(readonly finding: "known_value" | "digit_run" | "phone" | "email") {
    super(`LLM request blocked by privacy guard (${finding})`);
  }
}

const TOKEN = /⟦[A-Z0-9_]+⟧/g;
const DIGIT_RUN = /\d{5,}/;
const PHONEISH = /(?:\d[\s-]?){10,}/;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

export function assertSafeForLlm(serializedRequest: string, sensitiveValues: readonly string[]): void {
  const body = serializedRequest.replace(TOKEN, " ");
  const lower = body.toLowerCase();
  for (const v of sensitiveValues) {
    const t = v?.trim();
    if (t && t.length >= 3 && lower.includes(t.toLowerCase())) throw new PrivacyBoundaryError("known_value");
  }
  if (DIGIT_RUN.test(body)) throw new PrivacyBoundaryError("digit_run");
  if (PHONEISH.test(body)) throw new PrivacyBoundaryError("phone");
  if (EMAIL.test(body)) throw new PrivacyBoundaryError("email");
}
