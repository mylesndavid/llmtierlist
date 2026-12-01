"use client";

import { useMemo, useState } from "react";
import TierBoard from "./TierBoard";
import FullscreenBoard from "./FullscreenBoard";
import ValueScatter from "./ValueScatter";
import ValueTable from "./ValueTable";
import {
  BENCHMARKS,
  DEFAULT_PRESET,
  PRESETS,
  SHRINK_TASKS,
  USAGE_DAYS,
  formatCost,
  formatSeconds,
  presetByKey,
  type ScoredModel,
  scoreModels,
  type PresetKey,
  type ValueModel,
} from "@/lib/value";
import { ECI_URL, eciFitDroppedNote, eciFitFormula } from "@/lib/eci";
import type { Model } from "@/lib/types";

/** TierBoard/ModelChip want a catalog Model; fill what the chip shows and null the rest. */
function toChipModel(v: ValueModel): Model {
  return {
    id: v.id,
    slug: v.slug ?? "",
    name: v.name,
    vendor: v.vendor,
    vendor_slug: v.vendorSlug,
    description: "",
    license: v.openWeights ? "open-weights" : "proprietary",
    release_date: null,
    context_window: null,
    base_model_id: null,
    variant: null,
    price_in: null,
    price_out: null,
    input_modalities: null,
    output_modalities: null,
    params_b: null,
    active_params_b: null,
    is_moe: 0,
    hf_id: null,
    experts: null,
    experts_active: null,
    // TierBoard skips the /models link for custom entries; models outside the catalog have no page.
    is_custom: v.slug ? 0 : 1,
  };
}

function Slider({
  label,
  value,
  max,
  step,
  onChange,
}: {
  label: string;
  value: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
}) {
  return (
    <label className="block text-xs text-muted">
      <span className="flex justify-between">
        <span>{label}</span>
        <span className="font-mono text-foreground">{value}</span>
      </span>
      <input
        type="range"
        min={0}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="mt-1 w-full accent-[var(--foreground)]"
      />
    </label>
  );
}

export default function ValueTierList({
  models,
  initialPreset,
  showUsage,
  showOpenWeights = false,
}: {
  models: ValueModel[];
  initialPreset: PresetKey;
  showUsage: boolean;
  /** license data was available, so the open-weights filter can work */
  showOpenWeights?: boolean;
}) {
  const start = presetByKey(initialPreset) ?? presetByKey(DEFAULT_PRESET)!;
  const [preset, setPreset] = useState<PresetKey | null>(start.key);
  const [costWeight, setCostWeight] = useState<number>(start.costWeight);
  const [timeWeight, setTimeWeight] = useState<number>(start.timeWeight);
  const [view, setView] = useState<"table" | "tiers">("table");

  const result = useMemo(
    () => scoreModels(models, { costWeight, timeWeight }),
    [models, costWeight, timeWeight]
  );

  const placements = useMemo(() => {
    const map = new Map<string, Model[]>();
    for (const [tier, rows] of result.tiers) {
      const sorted = [...rows].sort(
        (a: ScoredModel<ValueModel>, b: ScoredModel<ValueModel>) => a.rank - b.rank
      );
      map.set(tier, sorted.map((r) => toChipModel(r.model)));
    }
    return map;
  }, [result]);

  function syncUrl(key: PresetKey | null) {
    const url = new URL(window.location.href);
    if (key && key !== DEFAULT_PRESET) url.searchParams.set("preset", key);
    else url.searchParams.delete("preset");
    window.history.replaceState(null, "", url.pathname + url.search);
  }

  function choosePreset(key: PresetKey) {
    const p = presetByKey(key)!;
    setPreset(key);
    setCostWeight(p.costWeight);
    setTimeWeight(p.timeWeight);
    syncUrl(key);
  }

  function custom<T>(set: (v: T) => void) {
    return (v: T) => {
      set(v);
      if (preset) {
        setPreset(null);
        syncUrl(null);
      }
    };
  }

  const fit = result.eciFit;
  const costEstimatedCount = result.models.filter((r) => r.costEstimated).length;
  const measuredCount = result.models.length - costEstimatedCount;
  const estimatedEciCount = result.models.filter((r) => r.eciEstimated).length;
  const realEciCount = result.models.length - estimatedEciCount;

  const segBtn = (on: boolean) =>
    `rounded-sm px-3 py-1.5 text-sm ${
      on ? "bg-foreground font-semibold text-black" : "text-muted hover:text-foreground"
    }`;

  return (
    <div className="space-y-6">
      <section className="space-y-2" aria-label="Weighting">
        <div className="flex flex-wrap items-center gap-2">
          <div
            className="flex flex-wrap gap-1 rounded-sm border border-edge bg-surface p-1"
            role="group"
            aria-label="Weight presets"
          >
            {PRESETS.map((p) => (
              <button
                key={p.key}
                type="button"
                aria-pressed={preset === p.key}
                onClick={() => choosePreset(p.key)}
                className={segBtn(preset === p.key)}
              >
                {p.label}
              </button>
            ))}
          </div>
          {preset == null && <span className="text-xs text-muted">Custom weights</span>}
        </div>
        <details className="group rounded-sm border border-edge bg-surface">
          <summary className="cursor-pointer select-none px-3 py-2 text-sm text-muted hover:text-foreground">
            Customize weights
          </summary>
          <div className="grid gap-4 border-t border-edge p-3 sm:grid-cols-2">
            <Slider label="Cost weight" value={costWeight} max={15} step={1} onChange={custom(setCostWeight)} />
            <Slider label="Time weight" value={timeWeight} max={15} step={1} onChange={custom(setTimeWeight)} />
          </div>
        </details>
      </section>

      <section className="space-y-2" aria-labelledby="scatter-heading">
        <h2 id="scatter-heading" className="sr-only">
          Quality against cost
        </h2>
        <ValueScatter
          rows={result.models}
          showUsage={showUsage}
          labelFrontier
          heightClass="h-[340px] sm:h-[460px] lg:h-[520px]"
        />
        <p className="text-xs text-muted">
          Each point is a model. The line joins the frontier: models no other model beats on
          quality for less money. Faded points are beaten on both.
          {costEstimatedCount > 0 &&
            " Hollow dashed points are newer models OpenRouter has not benchmarked yet; their cost per task is estimated from list prices."}
        </p>
      </section>

      <section className="space-y-3" aria-labelledby="models-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="models-heading" className="text-lg font-semibold">
            All models
          </h2>
          <div className="flex gap-1 rounded-sm border border-edge bg-surface p-1" role="group" aria-label="View">
            <button
              type="button"
              aria-pressed={view === "table"}
              onClick={() => setView("table")}
              className={segBtn(view === "table")}
            >
              Table
            </button>
            <button
              type="button"
              aria-pressed={view === "tiers"}
              onClick={() => setView("tiers")}
              className={segBtn(view === "tiers")}
            >
              Tiers
            </button>
          </div>
        </div>
        {/* The table stays mounted while hidden so its search, filters and page survive a view switch. */}
        <div hidden={view !== "table"}>
          <ValueTable
            rows={result.models}
            showUsage={showUsage}
            medianTimeS={result.medianTimeS}
            showOpenWeights={showOpenWeights}
            eciFit={fit}
          />
        </div>
        {view === "tiers" && (
          <FullscreenBoard title="The value tier list">
            <TierBoard placements={placements} />
          </FullscreenBoard>
        )}
      </section>

      <details className="rounded-sm border border-edge bg-surface text-sm text-muted">
        <summary className="cursor-pointer select-none px-3 py-2 font-semibold text-foreground">
          How the score works
        </summary>
        <div className="space-y-2 border-t border-edge p-3">
          <p>
            Quality (Q) comes from the{" "}
            <a href={ECI_URL} className="underline hover:text-foreground">
              Epoch Capabilities Index
            </a>{" "}
            (ECI), Epoch AI&apos;s single capability score combining dozens of benchmarks, including
            reasoning, maths, coding and agentic tasks. Q is the model&apos;s percentile rank by ECI
            among the {result.models.length} ranked models, 0 to 100: the best gets 100, the worst 0.
          </p>
          {estimatedEciCount > 0 && fit && (
            <p>
              Epoch has scored {realEciCount} of them. For the other {estimatedEciCount}, the ECI is
              estimated (marked est.) from OpenRouter&apos;s{" "}
              {BENCHMARKS.map((b) => b.label).join(" and ")} results with a least-squares fit over the{" "}
              {fit.n} models that have all three: <span className="font-mono">{eciFitFormula(fit)}</span>{" "}
              (accuracies as fractions), R² {fit.r2.toFixed(2)}, typical miss ±{fit.rmse.toFixed(1)} ECI
              points.{eciFitDroppedNote(fit) && ` ${eciFitDroppedNote(fit)}.`} Models with neither an ECI
              nor both OpenRouter results are not ranked.
            </p>
          )}
          <p>
            Cost and time per task come from OpenRouter&apos;s own runs of{" "}
            {BENCHMARKS.map((b) => b.label).join(" and ")}: the geometric means across the two of
            the average cost and generation time per task. Results
            come from OpenRouter&apos;s default routing where available; otherwise from an average of
            the providers it tested, weighted by number of questions (marked with *). The median
            OpenRouter-benchmarked model ({measuredCount} models) costs {formatCost(result.medianCost)}{" "}
            and takes {formatSeconds(result.medianTimeS)} per task.
          </p>
          {costEstimatedCount > 0 && (
            <p>
              OpenRouter has not benchmarked {costEstimatedCount} newer{" "}
              {costEstimatedCount === 1 ? "model" : "models"} that Epoch has scored (hollow, dashed
              points; cost shown with ~). Their cost per task is the same lab&apos;s most recent
              benchmarked model&apos;s cost, scaled by the difference in list price (or
              OpenRouter&apos;s median tokens per task at the model&apos;s prices when the lab has
              none); time per task is unknown. They do not move the medians.
            </p>
          )}
          <p className="font-mono text-foreground">
            score = Q − {costWeight} × log2(cost ÷ median cost) − {timeWeight} × log2(time ÷ median
            time)
          </p>
          <p>
            So each doubling of cost above the median takes {costWeight} points off, and each
            doubling of time takes {timeWeight}. Being cheaper or faster than the median adds the
            same amount. If a model has no cost or time data, that term is left out.
          </p>
          <p>
            Tiers split the ranking by percentile: S is the top 10%, A to 30%, B to 55%, C to 80%, D
            to 95%, F the rest. Models with equal scores share a tier.
          </p>
          <p>
            Before an ECI is estimated, OpenRouter accuracies from few tasks are pulled toward the
            benchmark average, so a lucky small sample can&apos;t inflate it. Each accuracy is
            blended with the benchmark&apos;s average as if that average had been measured on{" "}
            {SHRINK_TASKS} more tasks, so a result from 50 tasks moves two thirds of the way to the
            average and one from 2,000 tasks barely moves. Results whose 95% interval is wider than
            ±5 points are marked with †; the mark is information only.
          </p>
          {showUsage && (
            <p>
              Usage is total tokens on OpenRouter over the last {USAGE_DAYS} days, ranked against
              every model in OpenRouter&apos;s daily top list. Variants such as :free count toward
              their model. It is shown for context and does not affect the score.
            </p>
          )}
        </div>
      </details>
    </div>
  );
}
