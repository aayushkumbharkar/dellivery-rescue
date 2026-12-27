import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, type Metrics } from "./api";
import { box, cell, errorText, Problem, row } from "./ui";

const pct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
const num = (v: number | null) => (v === null ? "n/a" : String(v));
const minutes = (ms: number | null) => (ms === null ? "n/a" : `${Math.round(ms / 60_000)} min`);
const usd = (micro: number | null) => (micro === null ? "n/a" : `$${(micro / 1_000_000).toFixed(4)}`);

function rows(m: Metrics): [string, string][] {
  return [
    ["NDR cases", String(m.cases)],
    ["Contact attempted", String(m.contactAttempted)],
    ["Contact confirmed (customer replied)", String(m.contactConfirmed)],
    ["Resolved", String(m.resolved)],
    ["Reattempt or address update verified", String(m.reattemptScheduled)],
    ["Rescued (delivered later)", `${num(m.rescued.value)} — ${m.rescued.note}`],
    ["Rescue rate (lower bound)", pct(m.rescueRate)],
    ["Reattempt success (date passed, lower bound)", `${pct(m.reattemptSuccess.rate)} of ${m.reattemptSuccess.due}`],
    ["RTO: verified by us / reported by TMS", `${m.rto.verifiedByUs} / ${m.rto.reportedByTms} (${pct(m.rto.shareOfCases)} of cases)`],
    ["Opt-outs (TMS verified)", `${m.optOuts.suppressed} (${m.optOuts.tmsVerified})`],
    ["Escalations", `${m.escalations.cases} ${Object.entries(m.escalations.byTrigger).map(([k, v]) => `${k}: ${v}`).join(", ")}`],
    ["First contact, median / p90", `${minutes(m.timeToFirstContactMs.median)} / ${minutes(m.timeToFirstContactMs.p90)}`],
    ["Resolution time, median / p90", `${minutes(m.resolutionTimeMs.median)} / ${minutes(m.resolutionTimeMs.p90)}`],
    [
      "Cost",
      m.cost ? `${usd(m.cost.perUnitMicroUsd)} per ${m.cost.unit === "rescued_shipment" ? "rescued shipment" : "verified action"} (total ${usd(m.cost.totalMicroUsd)})` : "n/a — no cost events recorded",
    ],
  ];
}

export function MetricsPanel() {
  const [brands, setBrands] = useState<{ id: string; name: string }[]>([]);
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback((params: URLSearchParams) => {
    api<{ metrics: Metrics }>(`/metrics?${params}`)
      .then((r) => {
        setMetrics(r.metrics);
        setError(null);
      })
      .catch((e) => setError(errorText(e)));
  }, []);
  useEffect(() => {
    load(new URLSearchParams());
    api<{ brands: { id: string; name: string }[] }>("/brands").then((b) => setBrands(b.brands)).catch(() => setBrands([]));
  }, [load]);

  const apply = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const params = new URLSearchParams();
    for (const [k, v] of new FormData(ev.currentTarget)) if (typeof v === "string" && v) params.set(k, v);
    load(params);
  };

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
        <label>
          From <input type="date" name="from" />
        </label>
        <label>
          To <input type="date" name="to" />
        </label>
        <button type="submit">Apply</button>
      </form>
      <Problem text={error} />
      {metrics && (
        <>
        <dl className="ops-tiles">
          {[["Failed deliveries", metrics.cases], ["Resolved", metrics.resolved], ["Escalated to a person", metrics.escalations.cases], ["Opted out", metrics.optOuts.suppressed]].map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <div className="ops-scroll">
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <tbody>
            {rows(metrics).map(([label, value]) => (
              <tr key={label}>
                <th style={cell}>{label}</th>
                <td style={cell}>{value}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
        </>
      )}
    </section>
  );
}
