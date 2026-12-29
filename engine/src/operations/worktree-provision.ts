import { mapFailures } from "@lando/sdk/command-result";
import { AppDataIdentityError, AppWorktreeError } from "@lando/sdk/errors";
import { AbsolutePath, appIdentityKey } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { defineTransitions } from "@lando/sdk/transitions";
import { storeErrorRemediation } from "@lando/state-store";
import { Effect, Schema } from "effect";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
export const WORKTREE_PROVISION_VERSION = 1;

// Only the selected store names and a fingerprint of generations and claims survive the copy.
export const SeedProof = Schema.Struct({
  stores: Schema.Array(Schema.NonEmptyString).check(
    Schema.isMinLength(1),
    Schema.makeFilter((names) => names.every((name, i) => (names[i - 1] ?? "") < name)),
  ),
  digest,
});
export type SeedProof = typeof SeedProof.Type;

const intentFields = {
  appRoot: AbsolutePath,
  name: Schema.NonEmptyString,
  request: digest,
  source: digest,
  target: digest,
};
const beforeSeed = Schema.Literals(["staged", "writing"]);
export const WorktreeProvision = Schema.Union([
  Schema.Struct({
    ...intentFields,
    phase: Schema.Literal("staged"),
    target: Schema.Null,
    proof: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({ ...intentFields, phase: beforeSeed, proof: Schema.optionalKey(Schema.Never) }),
  Schema.Struct({ ...intentFields, phase: Schema.Literal("seeded"), proof: SeedProof }),
]);
export type WorktreeProvision = typeof WorktreeProvision.Type;
type StagedIntent = Omit<WorktreeProvision, "phase" | "proof">;
export type ProvisionIntent = Omit<Exclude<WorktreeProvision, { target: null }>, "phase" | "proof">;

export const provisionTransitions = defineTransitions<WorktreeProvision["phase"] | "absent" | "foreign">()({
  stage: { from: ["absent"], to: "staged" },
  bind: { from: ["staged"] },
  abandon: { from: ["staged"], to: "absent" },
  begin: { from: ["staged"], to: "writing" },
  seeded: { from: ["writing"], to: "seeded" },
  complete: { from: ["writing", "seeded"], to: "absent" },
  discard: { from: [...beforeSeed.literals, "seeded"], to: "absent", settledIn: ["absent"] },
});

export const provisionBucketSpecForKey = (key: string) => ({
  root: "userData" as const,
  namespace: "worktree-provision",
  key,
  schema: WorktreeProvision,
  version: WORKTREE_PROVISION_VERSION,
  mode: 0o600,
  lock: "advisory" as const,
  onCorrupt: "fail" as const,
});

const open = (root: AbsolutePath) =>
  Effect.flatMap(StateStore, (store) =>
    store.open(provisionBucketSpecForKey(`${appIdentityKey("owner", root)}.json`)),
  );
export const readProvision = (root: AbsolutePath) => open(root).pipe(Effect.flatMap((bucket) => bucket.get));

export const provisionChanged = (path: string) =>
  new AppWorktreeError({
    path,
    reason: "provision-changed",
    message: "The worktree, its seed request or its data no longer matches the original create.",
    remediation:
      "Check `lando worktree:list` and retry the original request unchanged or use another worktree.",
  });

export const provisionAdvice = {
  staged:
    "Fix the reported problem and repeat the same `lando worktree:create` from the original checkout without adding --adopt.",
  writing:
    "Seeding may be incomplete. Preserve any data you need and use a new worktree. Only destroy with --volumes if you intend to discard this data.",
  seeded:
    "Repeat the same `lando worktree:create` from the original checkout to retry startup without seeding again.",
};

/** Read under the app lock before copying or replacing the worktree's live data. */
export const worktreeDataConflict = Effect.fnUntraced(function* (root: AbsolutePath) {
  const pending = yield* readProvision(root);
  if (pending === null) return undefined;
  return {
    reason: "unfinished-worktree-seed",
    message: `Worktree seeding at ${root} is unfinished. Lando cannot safely copy or replace its data.`,
    remediation: provisionAdvice[pending.phase],
  };
});

export const sameProvision = (record: WorktreeProvision, intent: StagedIntent) =>
  record.appRoot === intent.appRoot &&
  record.name === intent.name &&
  record.request === intent.request &&
  record.source === intent.source &&
  record.target === intent.target;

type Step =
  | [intent: StagedIntent, step: { readonly operation: "stage" | "abandon" }]
  | [intent: ProvisionIntent, step: { readonly operation: "bind" | "begin" | "complete" }]
  | [intent: ProvisionIntent, step: { readonly operation: "seeded"; readonly proof: SeedProof }];

export const advanceProvision = Effect.fnUntraced(function* (...[intent, step]: Step) {
  const expected = step.operation === "bind" ? { ...intent, target: null } : intent;
  const { target, ...identity } = intent;
  const bucket = yield* open(intent.appRoot);
  yield* bucket.transition({
    transitions: provisionTransitions,
    operation: step.operation,
    state: (record) =>
      record === null ? "absent" : sameProvision(record, expected) ? record.phase : "foreign",
    next: (to) => {
      if (target === null) return to === "staged" ? { ...identity, target, phase: to } : null;
      switch (to) {
        case "absent":
        case "foreign":
          return null;
        case "staged":
        case "writing":
          return { ...identity, target, phase: to };
        case "seeded":
          return step.operation === "seeded" ? { ...identity, target, phase: to, proof: step.proof } : null;
        default:
          return to satisfies never;
      }
    },
    illegal: () => provisionChanged(intent.appRoot),
  });
});

export const discardProvision = Effect.fnUntraced(
  function* (appRoot: AbsolutePath) {
    const bucket = yield* open(appRoot);
    if ((yield* bucket.get) === null) return false;
    yield* bucket.transition({
      transitions: provisionTransitions,
      operation: "discard",
      state: (record) => (record === null ? "absent" : record.appRoot === appRoot ? record.phase : "foreign"),
      next: () => null,
      illegal: () => provisionChanged(appRoot),
    });
    return true;
  },
  (body, appRoot) =>
    body.pipe(
      mapFailures(
        (cause) =>
          new AppDataIdentityError({
            appRoot,
            message: "Could not retire the worktree seed record.",
            remediation: storeErrorRemediation(
              cause,
              "Check the worktree data record and retry data teardown.",
            ),
            cause,
          }),
      ),
    ),
);
