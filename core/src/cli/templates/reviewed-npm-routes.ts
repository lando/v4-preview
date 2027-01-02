import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { TemplateSourceError } from "@lando/sdk/errors";
import {
  type ReviewedNpmEvidence,
  checkReviewedNpmMetadata,
  matchesReviewedNpmRoutes,
  reviewedNpmLimits,
} from "@lando/source-acquisition/archive";
import { Effect, type Scope } from "effect";
import type { NpmRegistryConfig } from "../../recipes/npm-registry-config";
import {
  CliInvocation,
  type CliInvocationContext,
  processInvocationDefaults,
} from "../../runtime/invocation-context";
import { acquireReviewedNpm, reviewedNpmSelection } from "./reviewed-npm";

// Only the invocation host supplies these values. The digest pins the entire reviewed
// document, including subdirectory, exact version, archive integrity and runnable digest.
interface HostReview extends Omit<ReviewedNpmEvidence, "packument"> {
  readonly indexDigest: string;
  readonly ref: string;
  readonly signal: AbortSignal;
}

// The injected receiver claims exactly one route immediately before supplying its synthetic stream.
// Never fall back to an ambient transport.
type Receive = (
  url: string,
  maxBytes: number,
  claim: (destination: string) => boolean,
) => Effect.Effect<{ readonly status: number; readonly bytes: Uint8Array }, unknown>;

const refused = () =>
  new TemplateSourceError({
    kind: "index-mismatch",
    message: "The reviewed package request could not be verified for this invocation.",
    remediation: "Check the invocation, reviewed index, registry routes and package evidence.",
  });

// Capture the owner synchronously. Replaying the returned Effect cannot issue another intake.
export const bindReviewedNpmIntake = (
  owner: CliInvocationContext,
  scope: Scope.Scope,
  config: Pick<NpmRegistryConfig, "registryFor" | "credentialFor">,
  authority: HostReview | undefined,
  receive: Receive,
) => {
  const review = authority && Object.freeze({ ...authority });
  let used = false;

  return Effect.fnUntraced(function* (document: string, ref: string) {
    if (
      !review ||
      owner === processInvocationDefaults ||
      owner !== (yield* CliInvocation) ||
      scope !== (yield* Effect.scope) ||
      used
    )
      return yield* refused();
    used = true;
    const { locator } = yield* reviewedNpmSelection(document, ref);
    const active = () => scope.state._tag !== "Closed" && review.signal?.aborted === false;
    const configured = () =>
      config.registryFor(locator.name) === review.registry &&
      config.credentialFor(review.metadataUrl, review.registry) === undefined &&
      config.credentialFor(review.tarball, review.registry) === undefined;
    if (
      review.ref !== ref ||
      !document.isWellFormed() ||
      sha256Hex(document) !== review.indexDigest ||
      review.metadataUrl === review.tarball ||
      !matchesReviewedNpmRoutes(locator.name, review) ||
      !active() ||
      !configured()
    )
      return yield* refused();

    const revoked = Effect.callback<never, TemplateSourceError>((resume) => {
      const cancel = () => resume(Effect.fail(refused()));
      if (review.signal.aborted) return cancel();
      review.signal.addEventListener("abort", cancel, { once: true });
      return Effect.sync(() => review.signal.removeEventListener("abort", cancel));
    });

    const read = Effect.fnUntraced(function* (url: string, limit: number) {
      if (!active() || owner !== (yield* CliInvocation) || scope !== (yield* Effect.scope))
        return yield* refused();
      let open = true;
      let claimed = false;
      const claim = (destination: string) => {
        if (!open) return false;
        open = false;
        claimed = destination === url && configured() && active();
        return claimed;
      };
      const { status, bytes } = yield* Effect.try({
        try: () => receive(url, limit, claim),
        catch: refused,
      }).pipe(
        Effect.flatten,
        Effect.raceFirst(revoked),
        Effect.ensuring(
          Effect.sync(() => {
            open = false;
          }),
        ),
        mapFailures(refused),
      );
      if (
        !claimed ||
        !active() ||
        status !== 200 ||
        !(bytes instanceof Uint8Array) ||
        bytes.byteLength > limit
      )
        return yield* refused();
      return new Uint8Array(bytes);
    });
    const packument = yield* read(review.metadataUrl, reviewedNpmLimits.metadata);
    const { registry, metadataUrl, tarball } = review;
    const evidence = { registry, metadataUrl, tarball, packument };
    yield* checkReviewedNpmMetadata(locator, evidence).pipe(mapFailures(refused));
    const bytes = yield* read(tarball, reviewedNpmLimits.archive);
    const result = yield* acquireReviewedNpm(document, ref, bytes, evidence);
    if (!active()) return yield* refused();
    return result;
  });
};
