import { withCheckpointSeed } from "@lando/data-mover/snapshot-seed";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { SnapshotParticipant } from "@lando/sdk/plugins";
import {
  type AppPlanBase,
  type ServiceName,
  type VolumeCreationFact,
  snapshotHandle,
} from "@lando/sdk/schema";
import { DataMover, RuntimeCwd, RuntimeProvider, StateStore } from "@lando/sdk/services";
import type { CheckpointImage } from "@lando/state-store/volume-initialization";
import { Effect } from "effect";
import { withResolvedCwd } from "../landofile/app-resolution.ts";
import { finishInterruptedRestores } from "../lifecycle/interrupted-restores.ts";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import { withCheckpointSuspension } from "./checkpoint-runtime.ts";
import type { SeedInput } from "./checkpoint-seed-input.ts";
import { seedRefused } from "./checkpoint-seed-selection.ts";
import {
  freshSeedTarget,
  ownedSeedSource,
  quietSeedSource,
  transferSeedVolume,
  withSeedClaims,
} from "./checkpoint-seed-volumes.ts";
import { checkpointHolders } from "./checkpoint-stores.ts";

export type SeedCopy = {
  readonly input: SeedInput;
  readonly plan: AppPlanBase;
  readonly provider: PreparedRuntimeProvider;
  readonly participant: SnapshotParticipant | undefined;
};

const liveSeedVolumes = (input: Extract<SeedInput, { readonly kind: "live" }>) =>
  input.stores.filter(({ source }) => source.kind === "volume");

/** Live SQL starts with an ordinary initialized volume. SQLite restores a file, not a volume tree. */
const wholeVolumeSeedStores = (input: SeedInput) =>
  new Set(
    input.stores.flatMap(({ target }) =>
      target.kind === "volume" || (input.kind === "checkpoint" && target.kind === "sql")
        ? [target.physical]
        : [],
    ),
  );

export const sourcePlanForSeedSuspension = (input: SeedInput) =>
  input.kind === "live" && liveSeedVolumes(input).some(({ source }) => source.holders.length > 0)
    ? input.source
    : undefined;

/** Source-only preflight. Repeat under volume coordination before claiming the target. */
export const requireRunningSeedDatabase = Effect.fnUntraced(function* (
  provider: PreparedRuntimeProvider,
  plan: AppPlanBase,
  service: ServiceName,
) {
  const { status } = yield* provider.inspect({ app: plan.id, service, plan });
  if (status !== "running")
    return yield* seedRefused(
      plan.root,
      "source-database-not-running",
      `Lando can only copy data from a running source service. Start ${service} first.`,
      "Run `lando start` in the source app, then repeat the same create command there.",
    );
});

export const checkLiveSeedSources = Effect.fnUntraced(function* ({ input, provider }: SeedCopy) {
  if (input.kind === "live") {
    const volumes = new Set<string>();
    for (const { source } of input.stores) {
      const kind = source.kind;
      switch (kind) {
        case "volume":
          yield* ownedSeedSource(input.source, source.store);
          volumes.add(source.store);
          break;
        case "sql":
          yield* requireRunningSeedDatabase(provider, input.source, source.service);
          break;
        default:
          return kind satisfies never;
      }
    }
    if (volumes.size > 0) {
      // Only the target will start. Recovery must never stop a source service on its behalf.
      yield* finishInterruptedRestores({
        provider,
        stateStore: yield* StateStore,
        plans: [{ ...input.source, stores: input.source.stores.filter(({ name }) => volumes.has(name)) }],
        returning: new Set(),
      });
    }
  }
});

export const logicalSeed = Effect.fnUntraced(function* (seed: SeedCopy) {
  if (seed.input.kind !== "live") return;
  const { input, participant, plan } = seed;
  if (participant === undefined)
    return yield* seedRefused(
      plan.root,
      "snapshot-participant",
      "The logical database seed participant is unavailable.",
    );
  for (const { target } of input.stores) {
    if (target.kind !== "sql") continue;
    yield* participant.seed({
      plan,
      service: target.service,
      store: target.store,
      sourceRoot: input.source.root,
    });
  }
});

const copySeedStores = Effect.fnUntraced(function* (
  { input, plan, provider, participant }: SeedCopy,
  facts: readonly VolumeCreationFact[],
  checkpointImages: ReadonlyMap<string, CheckpointImage>,
) {
  const physical = yield* Effect.forEach(
    input.stores.flatMap(({ target }) => {
      const store = target.physical;
      return store === undefined ? [] : [{ target, store }];
    }),
    ({ target, store }) =>
      freshSeedTarget({ provider, plan, store, facts }).pipe(Effect.map((fresh) => ({ target, fresh }))),
  );
  const claimed = physical
    .filter(({ target }) => input.kind === "checkpoint" || target.kind !== "sql")
    .map(({ fresh }) => fresh);
  const mover = yield* DataMover;
  yield* withSeedClaims(claimed, checkpointImages, (claims) =>
    Effect.scoped(
      Effect.gen(function* () {
        if (input.kind === "checkpoint") {
          for (const { target, snapshot } of input.stores) {
            const address = { plan, service: target.service, store: target.store };
            const store = target.physical;
            const claim = store === undefined ? undefined : claims.get(store);
            if (target.kind !== "sqlite" && claim === undefined)
              return yield* seedRefused(
                plan.root,
                "seed-claim-missing",
                `No physical initialization claim for ${target.store}.`,
              );
            const run = Effect.gen(function* () {
              if (target.kind === "volume" && claim !== undefined)
                return yield* mover.restore(snapshotHandle(snapshot), claim.ref, { mode: "seed" });
              if (participant === undefined)
                return yield* seedRefused(
                  plan.root,
                  "snapshot-participant",
                  "The database seed participant is unavailable.",
                );
              let publishing = false;
              let committed = false;
              yield* participant.restore({
                ...address,
                snapshot,
                seed: true,
                // The pre-start barrier has no suspended group. The participant still checks its fresh target.
                verifyQuiet: Effect.void,
                beforeCommit: Effect.sync(() => {
                  publishing = true;
                }),
                onCommit: () => {
                  committed = publishing;
                },
              });
              if (!committed)
                return yield* seedRefused(
                  plan.root,
                  "seed-publication-unconfirmed",
                  `The database participant did not confirm publication of ${target.store}.`,
                );
            });
            yield* claim === undefined
              ? run
              : withCheckpointSeed(
                  {
                    checkpoint: input.checkpoint,
                    member: snapshot,
                    targetRoot: plan.root,
                    operationId: claim.operationId,
                  },
                  run,
                );
          }
          return;
        }
        // No database target has started yet. Source databases will be available again
        // before the later logical seed, even if they also held one of these volumes.
        const volumes = liveSeedVolumes(input);
        const copy = withCheckpointSuspension(
          { plan: input.source, provider },
          Effect.fnUntraced(function* ({ suspend }) {
            yield* suspend(checkpointHolders(volumes.map(({ source }) => source)));
            for (const { source, target } of volumes) {
              const quiet = yield* quietSeedSource(provider, input.source, source.store);
              const claim = claims.get(target.store);
              if (claim === undefined)
                return yield* seedRefused(
                  plan.root,
                  "seed-claim-missing",
                  `No initialization claim for ${target.store}.`,
                );
              yield* transferSeedVolume(provider, quiet, claim);
            }
          }),
        );
        yield* withResolvedCwd(input.source.root, copy).pipe(
          Effect.provideService(RuntimeCwd, input.source.root),
        );
      }),
    ),
  );
});

export const seedCopyBarrier = Effect.fnUntraced(function* (
  prepared: SeedCopy,
  images: ReadonlyMap<string, CheckpointImage>,
) {
  const { plan, provider } = prepared;
  const copy = (facts: readonly VolumeCreationFact[]) =>
    copySeedStores(prepared, facts, images).pipe(Effect.provideService(RuntimeProvider, provider));
  const services = yield* Effect.context<Effect.Services<ReturnType<typeof copy>>>();
  return {
    plan,
    wholeVolumes: wholeVolumeSeedStores(prepared.input),
    seed: (facts: readonly VolumeCreationFact[]) =>
      copy(facts).pipe(
        Effect.provide(services),
        mapFailures(
          (cause) =>
            new ProviderUnavailableError({
              providerId: provider.id,
              operation: "prepare-worktree-seed",
              message: cause.message,
              remediation:
                causeRemediation(cause) ??
                "Inspect the worktree seed failure and use a new, unused target volume.",
              cause,
            }),
        ),
      ),
  };
});
