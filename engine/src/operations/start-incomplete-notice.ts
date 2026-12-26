import { shellArg } from "@lando/paths/shell-quote";
import {
  causeRemediation,
  failureOutcomeFromCause,
  storageResetStartRemediation,
} from "@lando/sdk/command-result";
import { ServiceNotFoundError, ServiceParkError, ServiceStorageResetError } from "@lando/sdk/errors";
import { type AppPlanBase, type VolumeCreationFact, planAppIdentity } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Context, Effect, Exit, Option, Ref } from "effect";
import { CommandWarnings } from "../services/command-warnings.ts";
import { type ServiceObservation, observeServices } from "./service-observation.ts";

interface IncompleteStartState {
  readonly plan?: AppPlanBase;
  /** The app's own volumes that ephemeral event steps created during this attempt. */
  readonly stepVolumes: ReadonlySet<string>;
}

/**
 * Set by the outermost start-like operation. Nested starts (restart and rebuild run start)
 * share its first mutated plan instead of reporting twice or narrowing inventory to a subset.
 */
const IncompleteStartAttempt = Context.Reference<Ref.Ref<IncompleteStartState> | undefined>(
  "@lando/engine/IncompleteStartAttempt",
  { defaultValue: () => undefined },
);

const markAttempt = (update: (state: IncompleteStartState) => IncompleteStartState): Effect.Effect<void> =>
  Effect.flatMap(IncompleteStartAttempt, (attempt) =>
    attempt === undefined ? Effect.void : Ref.update(attempt, update),
  );

/** Records that this attempt is about to change app resources. */
export const markStartMutation = (plan: AppPlanBase): Effect.Effect<void> =>
  markAttempt((state) => (state.plan === undefined ? { ...state, plan } : state));

/** Records a volume an ephemeral event step created. A shared cache belongs to no app, so it is left out. */
export const markStepVolume = (
  plan: AppPlanBase,
  { nativeName, ownerRoot }: VolumeCreationFact,
): Effect.Effect<void> =>
  markAttempt((state) =>
    ownerRoot === planAppIdentity(plan).appRoot
      ? { ...state, stepVolumes: new Set([...state.stepVolumes, nativeName]) }
      : state,
  );

const listed = (names: ReadonlyArray<string>): string => (names.length === 0 ? "none" : names.join(", "));

export type IncompleteStartVerb = "start" | "restart" | "rebuild" | "storage:reset";

export interface IncompleteStartCommand {
  readonly verb: IncompleteStartVerb;
  readonly services?: readonly string[];
  /** A start that parks `services`, repeated as `--park` in rerun advice. */
  readonly park?: boolean;
  /** A reset's container paths, repeated as shell-quoted `--path` arguments in rerun advice. */
  readonly paths?: readonly string[];
  /** The command was approved with `--yes`, so a rerun needs it too. */
  readonly yes?: boolean;
  /** Databases this command already took back to a restore point. */
  readonly restored?: readonly string[];
  /** Snapshots the user named with `--restore-point`. A rerun offers its own. */
  readonly restorePoints?: readonly string[];
}

const VERB_LABEL: Readonly<Record<IncompleteStartVerb, string>> = {
  start: "Start",
  restart: "Restart",
  rebuild: "Rebuild",
  "storage:reset": "Storage reset",
};

export const rerunCommand = (command: IncompleteStartCommand): string =>
  [
    `lando ${command.verb}`,
    ...(command.services ?? []).map((service) => `-s ${shellArg(service)}`),
    ...(command.paths ?? []).map((path) => `--path ${shellArg(path)}`),
    ...(command.park === true ? ["--park"] : []),
    ...(command.yes === true ? ["--yes"] : []),
  ].join(" ");

/**
 * Nothing changed, so the error's own remedy is the advice. The rerun hint is added only when that
 * remedy names no other Lando command and the refusal did not come from a storage reset or a parked
 * start, whose every reason is pre-mutation and whose own remedy says what to fix.
 */
const permittedRerun = (command: IncompleteStartCommand, failure: unknown): string | undefined => {
  const rerun = rerunCommand(command);
  const remediation = causeRemediation(failure);
  const hasOtherCommand = [...(remediation ?? "").matchAll(/`(lando [^`]+)`/gu)].some(
    ([, named]) => named !== undefined && named !== rerun,
  );
  const invalidSelection = failure instanceof ServiceNotFoundError && failure.operation === "selectServices";
  const preMutationRefusal =
    failure instanceof ServiceStorageResetError || failure instanceof ServiceParkError;
  return hasOtherCommand || invalidSelection || preMutationRefusal ? undefined : rerun;
};

const stepVolumesSentence = (volumes: readonly string[]): string =>
  volumes.length === 0 ? "" : ` Volumes created by event steps: ${listed(volumes)}.`;

const unchangedNotice = (
  command: IncompleteStartCommand,
  failure: unknown,
  stepVolumes: ReadonlySet<string>,
): string => {
  const rerun = permittedRerun(command, failure);
  const { verb, restored = [] } = command;
  const other = stepVolumes.size === 0 ? "" : "other ";
  const changed =
    restored.length === 0
      ? `No ${other}app resources changed.`
      : `${listed(restored)} went back to ${restored.length === 1 ? "its restore point" : "their restore points"}. Nothing else changed.`;
  return `${VERB_LABEL[verb]} did not complete.${stepVolumesSentence([...stepVolumes])} ${changed}${
    rerun === undefined ? "" : ` Fix the reported error, then run \`${rerun}\`.`
  }`;
};

type FailureContext = ReturnType<typeof failureOutcomeFromCause>["failureContext"];

const contextStores = (context: FailureContext, key: string): ReadonlyArray<string> => {
  const value = context?.[key];
  return value === undefined ? [] : typeof value === "string" ? [value] : value;
};

// The reset ledger annotates its failure with this evidence. Repeating a partial reset could
// delete a fresh volume again.
const storageAdvice = (context: FailureContext): string | undefined => {
  const deleted = contextStores(context, "storageDeleted");
  const unconfirmed = contextStores(context, "storageDeleteUnconfirmed");
  const created = contextStores(context, "storageCreated");
  if (deleted.length === 0 && unconfirmed.length === 0 && created.length === 0) return undefined;
  return [
    ...(deleted.length === 0 ? [] : [`Storage already deleted: ${listed(deleted)}.`]),
    ...(unconfirmed.length === 0 ? [] : [`Storage may already be deleted: ${listed(unconfirmed)}.`]),
    ...(created.length === 0 ? [] : [`New volumes exist for: ${listed(created)}.`]),
    storageResetStartRemediation,
  ].join(" ");
};

const inventoryNotice = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  {
    command,
    failure,
    context,
    stepVolumes,
  }: {
    readonly command: IncompleteStartCommand;
    readonly failure: unknown;
    readonly context: FailureContext;
    readonly stepVolumes: ReadonlySet<string>;
  },
) {
  const services = Object.values(plan.services).map((service) => service.name);
  // Anything unobserved within the shared budget, provider selection included, is unverified.
  const registry = yield* Effect.serviceOption(RuntimeProviderRegistry);
  const observed: ReadonlyMap<string, ServiceObservation> = Option.isNone(registry)
    ? new Map()
    : yield* observeServices(registry.value.select(plan), plan, services);
  const running: string[] = [];
  const stopped: string[] = [];
  const paused: string[] = [];
  const unverified: string[] = [];
  for (const service of services) {
    const runtime = observed.get(service);
    if (runtime === undefined) {
      unverified.push(service);
      continue;
    }
    // Only a verified absent container is omitted; an id-less unknown is still unknown.
    if (runtime.status === "absent") continue;
    if (runtime.containerId === undefined) {
      unverified.push(service);
      continue;
    }
    switch (runtime.status) {
      case "running":
        running.push(service);
        break;
      case "restarting":
        running.push(`${service} (restarting)`);
        break;
      case "paused":
        paused.push(service);
        break;
      case "created":
      case "exited":
      case "dead":
        stopped.push(service);
        break;
      case "removing":
      case "unknown":
        unverified.push(service);
        break;
      default: {
        const exhaustive: never = runtime.status;
        return exhaustive;
      }
    }
  }
  // A storage reset deletes its targets after the steps ran, so its own sentences cover those.
  const reset = new Set([
    ...contextStores(context, "storageDeleted"),
    ...contextStores(context, "storageDeleteUnconfirmed"),
  ]);
  const kept = [...stepVolumes].filter((volume) => !reset.has(volume));
  const inspection = "Inspect `lando info` and `lando logs`";
  const storage = storageAdvice(context);
  const rerun = permittedRerun(command, failure);
  const advice =
    storage !== undefined
      ? `${inspection}. ${storage}`
      : rerun === undefined
        ? `${inspection}.`
        : `${inspection}; fix the reported error, then run \`${rerun}\`.`;
  return `${VERB_LABEL[command.verb]} did not complete. Resources were left in place. Running: ${listed(running)};${paused.length === 0 ? "" : ` paused: ${listed(paused)};`} created/stopped: ${listed(stopped)}; unverified: ${listed(unverified)}.${stepVolumesSentence(kept)} Agent forwarding/file sync remain active where established. ${advice} Run \`lando stop\` to shut down or \`lando destroy --keep-data\` to tear down the app without deleting named data volumes.`;
});

/**
 * Adds one human-only notice after a failed or interrupted start-like operation, listing what
 * the attempt left in place. Machine output and library callers get no notice.
 */
export const withIncompleteStartNotice = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  command: IncompleteStartCommand,
): Effect.fn.Return<A, E, R> {
  const owner = yield* IncompleteStartAttempt;
  const notices = Option.getOrUndefined(yield* Effect.serviceOption(CommandWarnings));
  if (owner !== undefined || notices === undefined || !notices.printsFailureNotices) return yield* effect;
  const mutated = yield* Ref.make<IncompleteStartState>({ stepVolumes: new Set() });
  return yield* effect.pipe(
    Effect.provideService(IncompleteStartAttempt, mutated),
    Effect.onExit((exit) =>
      Exit.isSuccess(exit)
        ? Effect.void
        : Ref.get(mutated).pipe(
            Effect.flatMap(({ plan, stepVolumes }) => {
              const { error: failure, failureContext: context } = failureOutcomeFromCause(exit.cause);
              return plan === undefined
                ? Effect.succeed(unchangedNotice(command, failure, stepVolumes))
                : inventoryNotice(plan, { command, failure, context, stepVolumes });
            }),
            Effect.flatMap(notices.addFailureNotice),
            // Even a defective notice sink must not append to the original command cause.
            Effect.ignoreCause,
          ),
    ),
  );
});
