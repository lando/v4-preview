import { AGENT_SESSION_LABEL } from "@lando/container-runtime/labels";
import { volumeRemovalEngine } from "@lando/container-runtime/volume-removal-engine";
import type { StoragePruneResult } from "@lando/sdk/app";
import { MessageInfoEvent } from "@lando/sdk/events";
import { planDataId } from "@lando/sdk/schema";
import { EventService } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";
import { userAppRef } from "../landofile/app-resolution.ts";
import { settleGoneVolume } from "../lifecycle/volume-removal.ts";
import { removalNotice, removeObservedService } from "./start-convergence.ts";
import { type StorageOwner, classifyStorageHolders } from "./storage-holders.ts";
import { type Candidate, approvalToken, frozenIdentity, owningEngine } from "./storage-prune-target.ts";
import { proveOwnedVolume } from "./storage-reset.ts";

type Skipped = StoragePruneResult["skipped"][number];
type Held = Extract<Skipped, { reason: "held" }>;
export type PendingSkip =
  | Exclude<Skipped, Held>
  | (Omit<Held, "holders"> & {
      readonly holders: readonly (string | { readonly id: string; readonly name: string })[];
    });
export type RemovedContainer = StoragePruneResult["containersRemoved"][number] & {
  readonly holderName: string;
};

export const unprovenPruneEngine = ({
  store: { name, scope },
}: Candidate): Extract<PendingSkip, { reason: "unproven" }> => ({
  store: name,
  scope,
  reason: "unproven",
  detail: "the storage engine identity could not be reverified",
});

/** A prior approved removal can release multiple volumes in this same locked execution. */
export const releaseCandidate = Effect.fnUntraced(function* (
  owner: StorageOwner,
  candidate: Candidate,
  removed: Map<string, RemovedContainer>,
) {
  const { plan, provider } = owner;
  const reported = { store: candidate.store.name, scope: candidate.store.scope };
  const keep = (skip: PendingSkip) => ({ kind: "skipped", skip }) as const;
  const changed = keep({ ...reported, reason: "not-approved" });
  if ((yield* owningEngine(provider)) !== candidate.identity.engine)
    return keep(unprovenPruneEngine(candidate));
  const engine = yield* volumeRemovalEngine(provider.id, candidate.identity);
  const proof = yield* proveOwnedVolume({ plan, store: candidate.store, provider }).pipe(engine.observe);
  switch (proof.kind) {
    case "absent":
      yield* engine.settle(
        "absent",
        settleGoneVolume({
          coordinationKey: candidate.identity.coordinationKey,
          nativeName: candidate.identity.nativeName,
          generation: candidate.identity.generation,
          ownerRoot: candidate.identity.ownerRoot,
          origin: "created",
        }),
      );
      return keep({ ...reported, reason: "gone" });
    case "unproven":
      return keep({ ...reported, reason: "unproven", detail: proof.detail });
    case "present":
      break;
    default:
      return proof satisfies never;
  }
  const frozen = frozenIdentity(candidate.identity.engine, proof.identity, candidate.identity.containers);
  if (
    approvalToken(frozen) !== approvalToken(candidate.identity) ||
    Object.hasOwn(proof.labels, AGENT_SESSION_LABEL)
  )
    return changed;
  const holders = yield* provider
    .volumeHolders({ app: planDataId(plan), ...reported }, { reclaimStaleHelpers: true })
    .pipe(engine.observe);
  const { usage, leftovers } = yield* classifyStorageHolders(owner, holders);
  switch (usage.kind) {
    case "held":
      return keep({ ...reported, reason: "held", holders, heldBy: usage.heldBy });
    case "helpers":
      return keep({ ...reported, reason: "helpers", holders: usage.holders });
    case "unheld":
    case "removed-service":
      break;
    default:
      return usage satisfies never;
  }
  const expected = candidate.identity.containers.filter(
    ({ container, service }) => removed.get(container)?.service !== service,
  );
  if (
    expected.length !== leftovers.size ||
    !expected.every(
      ({ container, service }) => !removed.has(container) && leftovers.get(container)?.service === service,
    )
  )
    return changed;
  const [live, ...rest] = holders.filter((h) => h.helper).map((h) => h.name);
  if (live !== undefined) return keep({ ...reported, reason: "helpers", holders: [live, ...rest] });
  const app = userAppRef(plan);
  const events = yield* EventService;
  const holderNames = new Map(holders.map(({ id, name }) => [id, name]));
  for (const [container, observation] of leftovers) {
    if ((yield* owningEngine(provider)) !== candidate.identity.engine)
      return keep(unprovenPruneEngine(candidate));
    const result = yield* removeObservedService(provider, observation, {
      app,
      events,
      providerId: plan.provider,
      onRemoved: () =>
        removed.set(container, {
          container,
          service: observation.service,
          holderName: holderNames.get(container) ?? container,
        }),
    });
    if (result.action !== "removed") return changed;
    yield* events.publish(
      MessageInfoEvent.make({
        body: removalNotice([observation.service], "prune"),
        timestamp: DateTime.nowUnsafe(),
      }),
    );
  }
  return undefined;
});
