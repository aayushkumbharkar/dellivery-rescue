import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, type CaseRow } from "./api";
import { box, cell, errorText, Problem, row, when } from "./ui";

const PAGE_SIZE = 25;
const REASONS = ["CUSTOMER_NOT_REACHABLE", "ADDRESS_ISSUE", "FUTURE_DELIVERY_REQUESTED", "CUSTOMER_REFUSED", "COD_NOT_READY", "UNKNOWN"];
const STATUSES = ["open", "in_progress", "resolved", "escalated", "closed", "needs_ops_review"];
const FILTERS: [name: string, label: string, options: [string, string][]][] = [
  ["reason", "Reason", REASONS.map((r) => [r, r])],
  ["status", "Status", STATUSES.map((s) => [s, s])],
  ["language", "Language", [["en", "English"], ["hi", "Hindi"], ["hinglish", "Hinglish"], ["ta", "Tamil"]]],
  ["escalated", "Escalated", [["true", "Yes"], ["false", "No"]]],
  ["optedOut", "Opted out", [["true", "Yes"], ["false", "No"]]],
  ["silent", "Silent mid-flow", [["true", "Yes"]]],
];

export function Queue({ onOpen }: { onOpen: (caseId: string) => void }) {
  const [brands, setBrands] = useState<{ id: string; name: string }[]>([]);
  const [query, setQuery] = useState<Record<string, string>>({});
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ total: number; cases: CaseRow[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ brands: { id: string; name: string }[] }>("/brands").then((b) => setBrands(b.brands)).catch(() => setBrands([]));
  }, []);

  const load = useCallback(() => {
    const params = new URLSearchParams({ ...query, page: String(page), pageSize: String(PAGE_SIZE) });
    api<{ total: number; cases: CaseRow[] }>(`/cases?${params}`)
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e) => setError(errorText(e)));
  }, [query, page]);
  useEffect(load, [load]);

  const apply = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const next: Record<string, string> = {};
    for (const [k, v] of new FormData(ev.currentTarget)) if (typeof v === "string" && v) next[k] = v;
    setPage(1);
    setQuery(next);
  };
  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1;

  return (
    <section>
      <form onSubmit={apply} style={{ ...box, ...row }}>
        <label>
          Brand{" "}
          <select name="brandId">
            <option value="">All</option>
            {brands.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
        {FILTERS.map(([name, label, options]) => (
          <label key={name}>
            {label}{" "}
            <select name={name}>
              <option value="">Any</option>
              {options.map(([v, text]) => (
                <option key={v} value={v}>
                  {text}
                </option>
              ))}
            </select>
          </label>
        ))}
        <label>
          From <input type="date" name="from" />
        </label>
        <label>
          To <input type="date" name="to" />
        </label>
        <label>
          AWB <input name="awb" />
        </label>
        <button type="submit">Apply</button>
        <button type="button" onClick={load}>
          Refresh
        </button>
      </form>
      <Problem text={error} />
      {data && (
        <>
          <p>{data.total} case(s)</p>
          <div className="ops-scroll">
          <table style={{ borderCollapse: "collapse", width: "100%" }}>
            <thead>
              <tr>
                {["AWB", "Brand", "Reason", "Status", "Conversation", "Language", "Flags", "Updated (IST)"].map((h) => (
                  <th key={h} style={cell}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.cases.map((c) => (
                <tr key={c.id}>
                  <td style={cell}>
                    <button type="button" onClick={() => onOpen(c.id)}>
                      {c.awb}
                    </button>
                  </td>
                  <td style={cell}>{c.brand}</td>
                  <td style={cell}>{c.reason}</td>
                  <td style={cell}>
                    <span className="ops-badge" data-status={c.status}>{c.outcome ? `${c.status} (${c.outcome})` : c.status}</span>
                  </td>
                  <td style={cell}>{c.conversationState ?? "none"}</td>
                  <td style={cell}>{c.language ?? "—"}</td>
                  <td style={cell}>{[c.escalated && "escalated", c.optedOut && "opted out"].filter(Boolean).join(", ")}</td>
                  <td style={cell}>{when(c.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          <div style={row}>
            <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)}>
              Previous
            </button>
            <span>
              Page {page} of {pages}
            </span>
            <button type="button" disabled={page >= pages} onClick={() => setPage(page + 1)}>
              Next
            </button>
          </div>
        </>
      )}
    </section>
  );
}
