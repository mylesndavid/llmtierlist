"use client";

import { useMemo, useState } from "react";
import TierBoard from "./TierBoard";
import FullscreenBoard from "./FullscreenBoard";
import ValueScatter from "./ValueScatter";
import ValueTable from "./ValueTable";
import type { UnscoredModel } from "@/lib/valueRows";
import {
  BENCHMARKS,
  DEFAULT_PRESET,
  DEFAULT_QUALITY_WEIGHTS,
  MIN_IMPUTE_FIT,
  PRESETS,
  QUALITY_INPUTS,
  QUALITY_WEIGHT_MAX,
  SHRINK_TASKS,
  USAGE_DAYS,
  formatCost,
  formatSeconds,
  presetByKey,
  type QualityInput,
  type QualityWeights,
  type ScoredModel,
  scoreModels,
  type PresetKey,
  type ValueModel,
} from "@/lib/value";
import { ECI_URL, eciFitDroppedNote, eciFitFormula } from "@/lib/eci";
import { CLAMP_MARGIN_POINTS, MIN_PROVISIONAL_ROWS, MIN_PROVISIONAL_ROW_MODELS, PROVISIONAL_DAYS } from "@/lib/provisionalText";
import { ARENA_DATASET_URL } from "@/lib/arena";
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
  note,
  title,
}: {
  label: string;
  value: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
  /** shown after the value, e.g. the input's share of Q */
  note?: string;
  title?: string;
}) {
  return (
    <label className="block text-xs text-muted" title={title}>
      <span className="flex justify-between gap-2">
        <span>{label}</span>
        <span className="font-mono text-foreground">
          {value}
          {note && <span className="ml-1 text-muted">{note}</span>}
        </span>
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
  unscored = [],
  initialPreset,
  showUsage,
  showOpenWeights = false,
}: {
  models: ValueModel[];
  /** recent models with no score yet: table rows only, never in the chart or tiers */
  unscored?: UnscoredModel[];
  initialPreset: PresetKey;
  showUsage: boolean;
  /** license data was available, so the open-weights filter can work */
  showOpenWeights?: boolean;
}) {
  const start = presetByKey(initialPreset) ?? presetByKey(DEFAULT_PRESET)!;
  const [preset, setPreset] = useState<PresetKey | null>(start.key);
  const [costWeight, setCostWeight] = useState<number>(start.costWeight);
  const [timeWeight, setTimeWeight] = useState<number>(start.timeWeight);
  const [qualityWeights, setQualityWeights] = useState<QualityWeights>({ ...DEFAULT_QUALITY_WEIGHTS });
  const [view, setView] = useState<"table" | "tiers">("table");

  const result = useMemo(
    () => scoreModels(models, { costWeight, timeWeight, quality: qualityWeights }),
    [models, costWeight, timeWeight, qualityWeights]
  );
  const unscoredRows = useMemo(() => {
    const ranked = new Set(result.models.map((r) => r.model.id));
    return unscored.filter((u) => !ranked.has(u.id));
  }, [result.models, unscored]);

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
    setQualityWeights({ ...DEFAULT_QUALITY_WEIGHTS });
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
  const provisionalCount = result.models.filter((r) => r.eciProvisional).length;
  const realEciCount = result.models.length - estimatedEciCount - provisionalCount;
  const usageNewCount = result.models.filter((r) => r.model.usageExcludedNew).length;
  const arenaRated = result.models.filter((r) => r.arena != null).length;
  const arenaEstimated = result.models.filter((r) => r.arenaEstimated).length;
  const tauMeasured = result.models.filter((r) => r.model.metrics.tau_bench_verified_airline != null).length;
  const tauEstimated = result.models.filter((r) => r.tauEstimated).length;
  const inUsageList = result.models.filter((r) => r.model.usage != null).length;

  // Inputs Q can use: usage only when it loaded, Arena only when it loaded.
  const available = new Set<QualityInput>(result.qualityAvailable);
  const sliders = QUALITY_INPUTS.filter((q) => available.has(q.key));
  const used = result.qualityWeights;
  const usedTotal = sliders.reduce((s, q) => s + used[q.key], 0);
  const share = (k: QualityInput) => (usedTotal > 0 && available.has(k) ? Math.round((used[k] / usedTotal) * 100) : 0);
  const allQualityZero = sliders.every((q) => qualityWeights[q.key] === 0);
  const mix = sliders
    .filter((q) => used[q.key] > 0)
    .map((q) => `${q.label} ${share(q.key)}%`)
    .join(" · ");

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
          <div className="space-y-3 border-t border-edge p-3">
            <div className="grid gap-4 sm:grid-cols-2">
              <Slider label="Cost weight" value={costWeight} max={15} step={1} onChange={custom(setCostWeight)} />
              <Slider label="Time weight" value={timeWeight} max={15} step={1} onChange={custom(setTimeWeight)} />
            </div>
            <div>
              <p className="mb-2 text-xs text-muted">
                Quality mix: {mix}
                {allQualityZero && " (all weights are 0, so the inputs count equally)"}
              </p>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                {sliders.map((q) => (
                  <Slider
                    key={q.key}
                    label={`${q.label} weight`}
                    title={q.title}
                    value={qualityWeights[q.key]}
                    note={`${share(q.key)}%`}
                    max={QUALITY_WEIGHT_MAX}
                    step={1}
                    onChange={custom((v: number) => setQualityWeights((w) => ({ ...w, [q.key]: v })))}
                  />
                ))}
              </div>
            </div>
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
          {costEstimatedCount > provisionalCount &&
            " Hollow dashed points are newer models OpenRouter has not benchmarked yet; their cost per task is estimated from list prices."}
          {provisionalCount > 0 &&
            " Hollow amber points are provisional: brand-new models whose quality rests on early benchmark results, from Epoch or the lab (cost from list prices)."}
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
            unscored={unscoredRows}
            showUsage={showUsage}
            medianTimeS={result.medianTimeS}
            showOpenWeights={showOpenWeights}
            eciFit={fit}
            qualityWeights={result.qualityWeights}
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
            Quality (Q) is a weighted mean of up to four percentile ranks among the{" "}
            {result.models.length} ranked models, each 0 to 100 (the best gets 100, the worst 0):
          </p>
          <ul className="list-disc space-y-1 pl-5">
            {available.has("usage") && (
              <li>
                <span className="text-foreground">Usage</span> (weight {used.usage}): tokens on
                OpenRouter over the last {USAGE_DAYS} days. This is revealed preference: what developers
                actually pay to run, which catches what benchmarks miss (models people find frustrating
                in real work), so it is weighted most. Variants such as :free and :batch count toward
                their model. Models outside OpenRouter&apos;s published top list ({result.models.length -
                inUsageList} of them) get the lowest usage rank; that is real information, so it is
                never estimated. A model released less than {USAGE_DAYS} days before the usage data
                has not had time to build usage, so until it has a full week its usage is not counted
                (shown as new; {usageNewCount} now) and its Q is the weighted mean of its other inputs.
                Usage still favours established models, and a cheap model gets more calls per dollar.
              </li>
            )}
            <li>
              <span className="text-foreground">ECI</span> (weight {used.eci}): the{" "}
              <a href={ECI_URL} className="underline hover:text-foreground">
                Epoch Capabilities Index
              </a>
              , Epoch AI&apos;s single capability score combining dozens of benchmarks (reasoning,
              maths, coding, agentic tasks). Epoch measures models at their highest reasoning setting,
              while cost and time here come from OpenRouter&apos;s default runs, so ECI alone flatters
              models that need a lot of reasoning to do well.
            </li>
            <li>
              <span className="text-foreground">τ²</span> (weight {used.tau}): OpenRouter&apos;s own
              τ²-bench airline accuracy, an agentic customer-service task run at the same default
              settings as the cost and time ({tauMeasured} models; adjusted for sample size, below).
            </li>
            {available.has("arena") && (
              <li>
                <span className="text-foreground">Arena</span> (weight {used.arena}):{" "}
                <a href={ARENA_DATASET_URL} className="underline hover:text-foreground">
                  LMArena
                </a>{" "}
                text rating from blind human votes ({arenaRated} models rated; the best of a
                model&apos;s modes). Human preference rewards style as well as substance, so it starts
                at weight 0; raise it under Customize weights.
              </li>
            )}
          </ul>
          <p>
            Only the ratios of the weights matter; the default {QUALITY_INPUTS.filter((q) => available.has(q.key))
              .map((q) => `${q.label} ${DEFAULT_QUALITY_WEIGHTS[q.key]}`)
              .join(", ")}{" "}
            is the same in every preset. With every quality weight at 0 the inputs count equally.
          </p>
          {(tauEstimated > 0 || arenaEstimated > 0) && (
            <p>
              Missing inputs are estimated, never left blank:{" "}
              {[
                tauEstimated > 0 && `${tauEstimated} models have no OpenRouter τ² result (OpenRouter has not run them)`,
                arenaEstimated > 0 && `${arenaEstimated} are not rated on LMArena`,
              ]
                .filter(Boolean)
                .join(" and ")}
              . For those, the missing percentile is predicted from each capability percentile the
              model does have (ECI, τ², Arena; not usage) with a straight-line fit between the two
              columns over the models that have both (at least {MIN_IMPUTE_FIT}), and the predictions
              are averaged and kept within 0 to 100. Estimated values are marked est. Leaving a
              missing input out instead would let a model skip its weakest test.
            </p>
          )}
          {estimatedEciCount > 0 && fit && (
            <p>
              Epoch has scored {realEciCount} of the ranked models. For the other {estimatedEciCount},
              the ECI is estimated (marked est.) from OpenRouter&apos;s{" "}
              {BENCHMARKS.map((b) => b.label).join(" and ")} results with a least-squares fit over the{" "}
              {fit.n} models that have all three: <span className="font-mono">{eciFitFormula(fit)}</span>{" "}
              (accuracies as fractions), R² {fit.r2.toFixed(2)}, typical miss ±{fit.rmse.toFixed(1)} ECI
              points.{eciFitDroppedNote(fit) && ` ${eciFitDroppedNote(fit)}.`} Models with neither an ECI
              nor both OpenRouter results are not ranked, except provisional ones (below).
            </p>
          )}
          {provisionalCount > 0 && (
            <p>
              Provisional scores ({provisionalCount} {provisionalCount === 1 ? "model" : "models"},
              marked provisional): a model released in the last {PROVISIONAL_DAYS} days that neither
              Epoch nor OpenRouter has scored would otherwise not appear at all. Labs publish a
              benchmark table on the model&apos;s Hugging Face card comparing it with models Epoch has
              scored, so each row of that table (rows the lab marks internal are skipped) is fitted
              by least squares from score to ECI over the compared models (at least{" "}
              {MIN_PROVISIONAL_ROW_MODELS}), and the new model&apos;s provisional ECI is the median of
              the rows&apos; predictions, kept within {CLAMP_MARGIN_POINTS} points of the compared
              models&apos; range. At least {MIN_PROVISIONAL_ROWS} usable rows are needed. A few
              models without such a table get a hand-entered value from the lab&apos;s own results.
              These are the lab&apos;s numbers, not independent ones; cost comes from list prices (no
              below-median bonus) and τ² is estimated as above. The provisional score is replaced as
              soon as Epoch publishes an ECI or OpenRouter benchmarks the model.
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
              {costEstimatedCount === 1 ? "model" : "models"}
              {provisionalCount > 0
                ? ` (${costEstimatedCount - provisionalCount} scored by Epoch, hollow dashed points; ${provisionalCount} provisional, hollow amber points)`
                : " that Epoch has scored (hollow, dashed points)"}
              ; their cost is shown with ~. Their cost per task is the same lab&apos;s most recent
              benchmarked model&apos;s cost, scaled by the difference in list price (or
              OpenRouter&apos;s median tokens per task at the model&apos;s prices when the lab has
              none, or when that model&apos;s measured cost implies far more tokens per task than
              usual, which means its price has changed since the run); time per task is unknown. They do not move the medians. An estimated cost can
              only cost points: a model whose estimate is below the median gets no bonus for it,
              because list prices say nothing about how many tokens the model really spends on a
              task, and an estimate that flatters a model should not lift it over measured ones.
            </p>
          )}
          <p className="font-mono text-foreground">
            score = Q − {costWeight} × log2(cost ÷ median cost) − {timeWeight} × log2(time ÷ median
            time)
          </p>
          <p>
            So each doubling of cost above the median takes {costWeight} points off, and each
            doubling of time takes {timeWeight}. Being cheaper or faster than the median adds the
            same amount, except for an estimated cost (see above). If a model has no cost or time
            data, that term is left out.
          </p>
          <p>
            Tiers split the ranking by percentile: S is the top 10%, A to 30%, B to 55%, C to 80%, D
            to 95%, F the rest. Models with equal scores share a tier.
          </p>
          <p>
            Before τ² is ranked or an ECI is estimated, OpenRouter accuracies from few tasks are
            pulled toward the benchmark average, so a lucky small sample can&apos;t inflate them. Each accuracy is
            blended with the benchmark&apos;s average as if that average had been measured on{" "}
            {SHRINK_TASKS} more tasks, so a result from 50 tasks moves two thirds of the way to the
            average and one from 2,000 tasks barely moves. Results whose 95% interval is wider than
            ±5 points are marked with †; the mark is information only.
          </p>
          {showUsage && (
            <p>
              The Usage column shows the model&apos;s rank by total tokens on OpenRouter over the last{" "}
              {USAGE_DAYS} days against every model in OpenRouter&apos;s daily top list (not only the
              ranked ones) and the token count.
            </p>
          )}
        </div>
      </details>
    </div>
  );
}
