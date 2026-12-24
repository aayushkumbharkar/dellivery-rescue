/**
 * Structured, PII-free logger. Logs carry IDs, reason codes, statuses, counts
 * and durations — never message bodies, names, phones, addresses or keys.
 *  - Forbidden keys are dropped entirely.
 *  - Error objects are reduced to their name/code.
 *  - Every string value is scrubbed for phones, emails, digit runs and
 *    registered sensitive values (last line of defence).
 */
export type LogValue = string | number | boolean | null | undefined;
export type LogFields = Record<string, LogValue>;

const FORBIDDEN_KEYS = new Set([
  "text", "body", "message", "messages", "content", "prompt", "completion",
  "name", "customer_name", "phone", "address", "line1", "landmark", "pincode", "city", "email",
  "api_key", "tms_api_key", "authorization", "token", "secret", "password", "key",
]);

const PHONEISH = /(?:\+?\d[\s-]?){10,}/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const DIGIT_RUN = /\d{5,}/g;
const BEARER = /bearer\s+\S+/gi;

export interface LoggerOptions {
  sensitiveValues?: readonly string[];
  base?: LogFields;
}

export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function scrub(value: string, sensitive: readonly string[]): string {
  let out = value.replace(BEARER, "[redacted]").replace(EMAIL, "[redacted]").replace(PHONEISH, "[redacted]").replace(DIGIT_RUN, "[redacted]");
  for (const v of sensitive) {
    const t = v?.trim();
    if (t && t.length >= 3) out = out.replace(new RegExp(escapeRe(t), "gi"), "[redacted]");
  }
  return out;
}

function sanitizeFields(fields: LogFields, sensitive: readonly string[]): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (FORBIDDEN_KEYS.has(k.toLowerCase())) {
      out[k] = "[redacted-key]";
      continue;
    }
    if (v === undefined) continue;
    if (v !== null && typeof v === "object") {
      const e = v as { name?: unknown; code?: unknown };
      out[k] = `[${typeof e.name === "string" ? e.name : "object"}${typeof e.code === "string" ? `:${e.code}` : ""}]`;
      continue;
    }
    out[k] = typeof v === "string" ? scrub(v, sensitive) : v;
  }
  return out;
}

export function createLogger(sink: (line: string) => void = (l) => console.log(l), opts: LoggerOptions = {}): Logger {
  const sensitive = opts.sensitiveValues ?? [];
  const base = opts.base ?? {};
  const emit = (level: string, event: string, fields: LogFields = {}) => {
    sink(JSON.stringify({ level, event: scrub(event, sensitive), ...sanitizeFields({ ...base, ...fields }, sensitive) }));
  };
  return {
    debug: (e, f) => emit("debug", e, f),
    info: (e, f) => emit("info", e, f),
    warn: (e, f) => emit("warn", e, f),
    error: (e, f) => emit("error", e, f),
    child: (fields) => createLogger(sink, { sensitiveValues: sensitive, base: { ...base, ...fields } }),
  };
}
