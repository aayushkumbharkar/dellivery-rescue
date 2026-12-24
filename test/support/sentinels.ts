/**
 * Synthetic sentinel PII. These values are fabricated and exist only to prove
 * that sensitive data never crosses the LLM or logging boundary.
 */
export const SENTINEL = {
  name: "Zorawar Sentinelkumar",
  phone: "9000012345",
  line1: "Flat 707, Sentinel Towers, Sector 99",
  landmark: "Zebra Fountain",
  city: "Sentinelpur",
  pincode: "560099",
  badPincode: "56009",
  email: "zorawar.sentinel@example.invalid",
} as const;

export const SENTINEL_VALUES: string[] = [
  SENTINEL.name,
  ...SENTINEL.name.split(" "),
  SENTINEL.phone,
  SENTINEL.line1,
  SENTINEL.landmark,
  SENTINEL.city,
  SENTINEL.pincode,
  SENTINEL.badPincode,
  SENTINEL.email,
];

/** Returns the sentinel values found in a string (case-insensitive). */
export function findSentinels(haystack: string): string[] {
  const h = haystack.toLowerCase();
  return SENTINEL_VALUES.filter((v) => h.includes(v.toLowerCase()));
}

export const SENTINEL_KNOWN = {
  name: SENTINEL.name,
  phone: SENTINEL.phone,
  line1: "Plot 12, Old Mill Road",
  landmark: "Clock Tower",
  city: SENTINEL.city,
  pincode: "400013",
};
