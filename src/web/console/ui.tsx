import type { CSSProperties } from "react";

export const box: CSSProperties = { border: "1px solid #ccd", borderRadius: 6, padding: "0.75rem", marginBottom: "0.75rem" };
export const row: CSSProperties = { display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "center" };
export const cell: CSSProperties = { borderBottom: "1px solid #e3e3ee", padding: "0.3rem 0.5rem", textAlign: "left" };
export const when = (ms: number | null) => (ms === null ? "—" : new Date(ms).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }));
export const errorText = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong");

export function Problem({ text }: { text: string | null }) {
  return text ? (
    <p role="alert" style={{ color: "#a00" }}>
      {text}
    </p>
  ) : null;
}
