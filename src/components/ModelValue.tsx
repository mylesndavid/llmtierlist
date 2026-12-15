import Link from "next/link";
import { loadValueData } from "@/lib/valueLoad";
import { estimateCostTitle } from "@/lib/estimates";
import { eciTitle } from "@/lib/eci";
import {
  USAGE_NEW_LABEL,
  USAGE_NEW_NOTE,
  formatCost,
  formatSeconds,
  formatUsage,
  qualityBreakdown,
  type ScoredModel,
  type ValueModel,
} from "@/lib/value";
import { provisionalLine, provisionalLink, provisionalMethodText, provisionalTitle } from "@/lib/provisionalText";
import { TierBadge } from "./ReleaseRow";

function Stat({ label, title, children }: { label: string; title?: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0" title={title}>
      <dt className="text-[10px] font-semibold uppercase tracking-wide text-muted">{label}</dt>
      <dd className={`mt-0.5 font-mono text-sm ${title ? "cursor-help" : ""}`}>{children}</dd>
    </div>
  );
}

function eciNote(r: ScoredModel<ValueModel>): string {
  const e = r.model.eci;
  if (e?.provisional) return provisionalTitle(r.model.vendor, r.eci, e.provisional);
  if (r.eciEstimated) return "Estimated from OpenRouter's GPQA and τ²: Epoch AI has not scored this model";
  return e ? eciTitle(e) : "Epoch Capabilities Index";
}

/** The provisional ECI's source and the benchmark rows behind it. */
function ProvisionalDetail({ r }: { r: ScoredModel<ValueModel> }) {
  const info = r.model.eci?.provisional;
  if (!info) return null;
  return (
    <div className="mt-4 border-l-2 border-amber-400/70 pl-3 text-xs text-muted">
      <p>
        {info.method !== "epoch-benchmarks" && (
          <span className="mr-1.5 rounded-sm border border-amber-400/60 px-1 py-px text-[10px] font-medium uppercase tracking-wide text-amber-300">
            provisional
          </span>
        )}
        {provisionalLine(r.model.vendor, info)}{" "}
        <a href={provisionalLink(info)} target="_blank" rel="noopener noreferrer" className="underline hover:text-foreground">
          {info.method === "epoch-benchmarks" ? "Epoch's benchmarks" : "Source"}
        </a>
      </p>
      {info.method === "epoch-benchmarks" && info.rows.length > 0 && (
        <p className="mt-1">{provisionalMethodText(r.eci, info)}</p>
      )}
      {info.method !== "epoch-benchmarks" && info.rows.length > 0 && (
        <p className="mt-1">
          ECI {r.eci.toFixed(1)} is the median of {info.rows.length} benchmark rows, each a straight-line fit
          from score to Epoch&apos;s ECI over the compared models
          {info.clamped && info.raw != null ? ` (median ${info.raw.toFixed(1)}, clamped to the compared range)` : ""}:{" "}
          {info.rows.map((x) => `${x.benchmark} ${x.target} → ${x.predicted.toFixed(1)}`).join("; ")}. Compared:{" "}
          {info.compared.map((c) => `${c.column} ${c.eci.toFixed(1)}`).join(", ")}.
        </p>
      )}
    </div>
  );
}

/**
 * The model's current place in the value ranking (Balanced preset): tier,
 * value score, rank, Q and its inputs, from the same loader as the home page.
 * Renders nothing when the model is not ranked.
 */
export default async function ModelValue({ modelId }: { modelId: string }) {
  const value = await loadValueData();
  if (!value.ok) return null;
  const r = value.byId.get(modelId);
  if (!r) return null;
  const total = value.result.models.length;
  const weights = value.result.qualityWeights;
  const u = r.model.usage;

  return (
    <section className="border border-edge bg-surface p-4 sm:p-5" aria-labelledby="value-heading">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="value-heading" className="text-sm font-semibold">
          Value ranking
        </h2>
        <Link href="/" className="text-xs text-muted underline hover:text-foreground">
          Balanced preset · how the score works
        </Link>
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4 lg:grid-cols-7">
        <Stat label="Tier">
          <TierBadge tier={r.tier} />
        </Stat>
        <Stat label="Value score">{r.score.toFixed(1)}</Stat>
        <Stat label="Rank">
          #{r.rank} <span className="text-muted">of {total}</span>
        </Stat>
        <Stat label="Quality (Q)" title={qualityBreakdown(r, weights)}>
          {r.quality.toFixed(1)}
        </Stat>
        <Stat label="ECI" title={eciNote(r)}>
          {r.eci.toFixed(1)}
          {r.eciProvisional ? (
            <span className="text-amber-300"> prov.</span>
          ) : r.eciEstimated ? (
            <span className="text-muted"> est.</span>
          ) : null}
        </Stat>
        <Stat
          label="Cost/task"
          title={r.model.estimate ? estimateCostTitle(r.model.estimate) : "Geometric mean over OpenRouter's GPQA and τ² runs"}
        >
          {r.costEstimated && r.cost != null ? "~" : ""}
          {formatCost(r.cost)}
          {r.timeS != null && <span className="text-muted"> · {formatSeconds(r.timeS)}</span>}
        </Stat>
        {value.showUsage && (
          <Stat
            label="Usage (7d)"
            title={r.model.usageExcludedNew ? USAGE_NEW_NOTE : u ? "Rank and tokens on OpenRouter, last 7 days" : "Outside OpenRouter's top list"}
          >
            {r.model.usageExcludedNew ? (
              <span className="text-muted">new</span>
            ) : u ? (
              formatUsage(u)
            ) : (
              <span className="text-muted">—</span>
            )}
          </Stat>
        )}
      </dl>
      <p className="mt-3 text-xs text-muted">
        {r.frontier
          ? "On the frontier: no other model has higher quality for less."
          : r.dominatedBy
            ? `Beaten by ${r.dominatedBy.name}: equal or higher quality for less.`
            : "No cost data, so it is not placed against the frontier."}
        {r.model.usageExcludedNew && value.showUsage && ` Usage: ${USAGE_NEW_LABEL}.`}
      </p>
      <ProvisionalDetail r={r} />
    </section>
  );
}
