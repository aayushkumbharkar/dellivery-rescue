import type { CSSProperties } from "react";

export const box: CSSProperties = { background: "#fff", border: "1px solid #c9d6e6", borderRadius: 4, padding: "0.9rem 1rem", marginBottom: "0.75rem" };
export const row: CSSProperties = { display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "center" };
export const cell: CSSProperties = { borderBottom: "1px solid #dbe4ef", padding: "0.45rem 0.7rem", textAlign: "left" };
export const when = (ms: number | null) => (ms === null ? "—" : new Date(ms).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }));
export const errorText = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong");

export function Problem({ text }: { text: string | null }) {
  return text ? (
    <p role="alert" style={{ color: "#a00" }}>
      {text}
    </p>
  ) : null;
}
