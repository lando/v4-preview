import {
  activePodmanStorageIdentity,
  withAppStorageActivation,
} from "@lando/container-runtime/provider-assembly";
import type { AppPlanBase } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import { observeStorageEngine, owningEngine } from "./storage-prune-target.ts";
import { type StorageResetProof, preflightStorageReset } from "./storage-reset.ts";
import {
  type ReviewedStorageReset,
  canInitializeStorage,
  engineRefusal,
  requireResetEngine,
  requireUnidentifiedResetEngine,
  resetReviewChanged,
} from "./storage-reset-approval.ts";
import type { StorageResetSelection } from "./storage-reset-selection.ts";

export interface AdmittedStorageReset {
  readonly selection: StorageResetSelection;
  readonly proven: StorageResetProof;
  readonly engine: string;
}

/** Reject a different store before preflight can reclaim its stale helpers. */
export const admitResetEngine = Effect.fnUntraced(function* ({
  plan,
  selection,
  provider,
  reviewed,
  freshStorage,
}: {
  readonly plan: AppPlanBase;
  readonly selection: StorageResetSelection;
  readonly provider: PreparedRuntimeProvider;
  readonly reviewed: ReviewedStorageReset | undefined;
  readonly freshStorage: boolean;
}) {
  const engine = yield* observeStorageEngine(provider);
  if (engine === undefined) {
    if (
      !freshStorage ||
      !canInitializeStorage(provider) ||
      (reviewed !== undefined && reviewed.engine !== null)
    )
      return yield* engineRefusal(provider);
    // A matching endpoint is not proof; an absence-only review still cannot move to another one.
    if (reviewed !== undefined && reviewed.unidentifiedAt !== provider.runtimeIdentity)
      return yield* resetReviewChanged(plan, selection);
  } else if (reviewed !== undefined && reviewed.engine !== engine.key) {
    return yield* resetReviewChanged(plan, selection);
  }
  return { selection, engine, reviewed };
});

type ResetAdmission = Effect.Success<ReturnType<typeof admitResetEngine>>;
type StorageResetAdmission = {
  readonly plan: AppPlanBase;
  readonly provider: PreparedRuntimeProvider;
  readonly reset: ResetAdmission | undefined;
};

/** Compare the live, locked proof with what the user confirmed, before any holder stops. */
const requireReviewedVolumes = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  selection: StorageResetSelection,
  {
    reviewed,
    proven,
    engine,
  }: {
    readonly reviewed: ReviewedStorageReset;
    readonly proven: StorageResetProof;
    readonly engine: string | null | undefined;
  },
) {
  const unchanged =
    engine === reviewed.engine &&
    proven.length === reviewed.volumes.length &&
    proven.every(({ store, previous }) => {
      const seen = reviewed.volumes.find((volume) => volume.store === store)?.previous;
      switch (previous.kind) {
        case "absent":
          return seen?.kind === "absent";
        case "present":
          return seen?.kind === "present" && seen.generation === previous.generation;
        default:
          return previous satisfies never;
      }
    });
  if (!unchanged) return yield* resetReviewChanged(plan, selection);
});

export const proveStorageReset = Effect.fnUntraced(function* ({
  plan,
  provider,
  reset,
  applied,
}: StorageResetAdmission & { readonly applied: AppPlanBase | undefined }) {
  if (reset === undefined) return undefined;
  const { selection, engine, reviewed } = reset;
  if (engine === undefined) {
    // Marker initialization was a separate native request. A volume or holder that appeared
    // meanwhile is still not part of this admission, even on the winning store.
    const { proof: proven } = yield* preflightStorageReset({
      plan,
      applied,
      provider,
      selection,
      absenceOnly: true,
    });
    const winner = yield* requireActivationWinner(provider);
    return { selection, proven, engine: winner.key } satisfies AdmittedStorageReset;
  }
  const { proof: proven } = yield* preflightStorageReset({ plan, applied, selection, provider });
  if (reviewed !== undefined)
    yield* requireReviewedVolumes(plan, selection, {
      reviewed,
      proven,
      engine: yield* owningEngine(provider),
    });
  return { selection, engine: engine.key, proven } satisfies AdmittedStorageReset;
});

/** Lock discovery itself must not run a volume witness on an unidentified engine. */
export const resetCoordinationProvider = ({
  provider,
  reset,
}: Pick<StorageResetAdmission, "provider" | "reset">) =>
  reset !== undefined && reset.engine === undefined
    ? ({
        ...provider,
        locateVolume: (ref) => provider.locateVolume(ref, { metadataOnly: true }),
      } satisfies PreparedRuntimeProvider)
    : provider;

const requireActivationWinner = Effect.fnUntraced(function* (provider: PreparedRuntimeProvider) {
  const winner = yield* activePodmanStorageIdentity(provider.id);
  if (winner === undefined) return yield* engineRefusal(provider);
  const engine = yield* requireResetEngine(provider);
  if (engine.proof?.identity.fingerprint !== winner.fingerprint) return yield* engineRefusal(provider);
  return engine;
});

/** After lock acquisition, admit only an empty reset, then bind the real provider's stored winner. */
export const withFreshResetActivation = Effect.fnUntraced(function* <A, E, R>(
  { plan, provider, reset, selectedPlan }: StorageResetAdmission & { readonly selectedPlan: AppPlanBase },
  body: Effect.Effect<A, E, R>,
) {
  if (reset === undefined || reset.engine !== undefined) return yield* body;
  const { selection, reviewed } = reset;
  const proveAbsence = preflightStorageReset({
    plan,
    applied: undefined,
    provider,
    selection,
    absenceOnly: true,
  });
  const { proof: proven } = yield* proveAbsence;
  yield* requireUnidentifiedResetEngine({ plan, selection, provider, hasReview: reviewed !== undefined });
  if (reviewed !== undefined)
    yield* requireReviewedVolumes(plan, selection, { reviewed, proven, engine: null });
  return yield* withAppStorageActivation(
    provider,
    selectedPlan,
    requireActivationWinner(provider).pipe(Effect.andThen(body)),
  );
});
