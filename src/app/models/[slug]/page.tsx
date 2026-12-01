import { Suspense } from "react";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import {
  getCurrentUser,
  getModelById,
  getModelScoreHistory,
  getReviewsForModel,
  getUserVotes,
} from "@/lib/data";
import { loadModelForPage } from "@/lib/modelPage";
import { plainDescription } from "@/lib/tiers";
import VoteButtons from "@/components/VoteButtons";
import StarRating from "@/components/StarRating";
import ReviewForm from "@/components/ReviewForm";
import ReviewCard from "@/components/ReviewCard";
import VendorLogo from "@/components/VendorLogo";
import ScoreHistory from "@/components/ScoreHistory";
import ValueHistory from "@/components/ValueHistory";
import { getValueHistory } from "@/lib/valueHistory";
import SpecGrid from "@/components/SpecGrid";
import ExpandableText from "@/components/ExpandableText";
import XPosts, { XPostsSkeleton } from "@/components/XPosts";
import ArenaRatings from "@/components/ArenaRatings";
import EpochBenchmarks from "@/components/EpochBenchmarks";
import ProviderStats from "@/components/ProviderStats";
import ModelValue from "@/components/ModelValue";

export const dynamic = "force-dynamic";

export default async function ModelPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  // D1's catalog row, or the OpenRouter listing for a model the catalog sync has not picked up yet
  const found = await loadModelForPage(slug);
  // custom entries belong to their creator's lists, not the public catalog
  if (!found || found.model.is_custom) notFound();
  const { model } = found;
  // Votes and reviews need the catalog row; a model only in OpenRouter's list has none yet.
  const community = found.source === "d1";

  // Variants (thinking modes, service tiers) share the base model's page so
  // votes and reviews don't fragment.
  if (community && model.variant && model.base_model_id) {
    const base = await getModelById(model.base_model_id);
    if (base) redirect(`/models/${base.slug}`);
  }

  const [reviews, userVotes, user, history, valueHistory] = community
    ? await Promise.all([
        getReviewsForModel(model.id),
        getUserVotes(),
        getCurrentUser(),
        getModelScoreHistory(model.id),
        getValueHistory(model.id),
      ])
    : [[], {} as Record<string, number>, null, [], []];

  const myReview = user ? reviews.find((r) => r.user_id === user.id) : undefined;
  const stats = model.stats;

  return (
    <div className="space-y-8">
      <section className="border border-edge bg-surface p-4 sm:p-6">
        <div className="flex items-start gap-3 sm:gap-4">
          <Link
            href={`/labs/${model.vendor_slug}`}
            aria-label={`All ${model.vendor} models`}
            title={`All ${model.vendor} models`}
            className="grid h-11 w-11 shrink-0 place-items-center rounded-sm bg-surface-2 p-2 transition-colors hover:bg-surface sm:h-16 sm:w-16 sm:p-3"
          >
            <VendorLogo vendorSlug={model.vendor_slug} className="h-full w-full" />
          </Link>
          <div className="min-w-0 flex-1">
            <h1 className="break-words text-lg font-bold leading-tight sm:text-2xl">
              {model.name}
            </h1>
            <p className="mt-0.5 flex flex-wrap items-center gap-2 text-sm text-muted">
              <Link href={`/labs/${model.vendor_slug}`} className="hover:text-foreground hover:underline">
                {model.vendor}
              </Link>
              <span className="border border-edge px-1.5 py-0.5 text-[10px] sm:text-xs">
                {model.license === "open-weights" ? "Open weights" : "Proprietary"}
              </span>
              {model.is_moe ? (
                <span className="border border-edge px-1.5 py-0.5 text-[10px] sm:text-xs">
                  MoE
                </span>
              ) : null}
            </p>
          </div>
          {community && (
            <VoteButtons
              modelId={model.id}
              netScore={stats.net_score}
              userVote={userVotes[model.id] ?? 0}
              signedIn={!!user}
              size="lg"
            />
          )}
        </div>
        <ExpandableText text={plainDescription(model.description)} />
        <div className="mt-4">
          <SpecGrid model={model} />
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-muted">
          {community ? (
            <span>
              {stats.upvotes} up · {stats.downvotes} down
            </span>
          ) : (
            <span>
              {found.reason === "not-in-catalog"
                ? "Just listed on OpenRouter: votes and reviews open once it reaches our catalog (synced every 6 hours)."
                : "Votes and reviews are unavailable right now."}
            </span>
          )}
          <Link
            href={`/compare?a=${model.slug}`}
            className="underline decoration-dotted underline-offset-2 hover:text-foreground"
          >
            Compare with another model
          </Link>
          {stats.avg_rating != null && (
            <span className="flex items-center gap-1">
              <StarRating rating={Number(stats.avg_rating)} size="text-xs" />
              <span>{Number(stats.avg_rating).toFixed(1)} ({stats.review_count} reviews)</span>
            </span>
          )}
        </div>
      </section>

      <Suspense fallback={null}>
        <ModelValue modelId={model.id} />
      </Suspense>

      {community && <ScoreHistory points={history} live={stats.net_score} />}

      <ValueHistory points={valueHistory} />

      <Suspense fallback={<XPostsSkeleton />}>
        <XPosts model={{ id: model.id, name: model.name }} />
      </Suspense>

      {/* Outside data: each section renders nothing when its source has no data. */}
      <Suspense fallback={null}>
        <ArenaRatings modelId={model.id} />
      </Suspense>
      <Suspense fallback={null}>
        <EpochBenchmarks modelId={model.id} />
      </Suspense>
      <Suspense fallback={null}>
        <ProviderStats modelId={model.id} />
      </Suspense>

      {community && (
        <section className="space-y-4">
          <h2 className="text-xl font-bold">
            Reviews <span className="text-sm font-normal text-muted">({reviews.length})</span>
          </h2>
          <ReviewForm
            modelId={model.id}
            modelSlug={model.slug}
            signedIn={!!user}
            existing={myReview ? { rating: myReview.rating, title: myReview.title, body: myReview.body } : undefined}
          />
          <div className="space-y-3">
            {reviews.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted">
                No reviews yet — be the first to review {model.name}.
              </p>
            ) : (
              reviews.map((r) => (
                <ReviewCard
                  key={r.id}
                  review={r}
                  isOwn={user?.id === r.user_id}
                  modelSlug={model.slug}
                />
              ))
            )}
          </div>
        </section>
      )}
    </div>
  );
}
