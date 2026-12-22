import { TemplateRunStateError } from "@lando/sdk/errors";
import { AbsolutePath } from "@lando/sdk/schema";
import { defineTransitions } from "@lando/sdk/transitions";
import { Schema } from "effect";

// Preserve extra keys through parsing so the check can reject them instead of stripping them.
const closedStruct = <const Fields extends Schema.Struct.Fields>(fields: Fields) => {
  const keys = new Set(Object.keys(fields));
  return Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]).check(
    Schema.makeFilter((value) => Object.keys(value).every((key) => keys.has(key)), {
      expected: "only declared journal fields",
    }),
  );
};

const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const Identifier = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u));
const ProjectPath = Schema.String.check(
  Schema.makeFilter(
    (path: string) =>
      !/^[a-zA-Z]:/u.test(path) &&
      !path.includes("\\") &&
      !path.includes("\0") &&
      path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."),
    { expected: "a destination-relative path with slash separators" },
  ),
);

const RunInputs = closedStruct({
  templateDigest: Digest,
  planDigest: Digest,
  answerDigest: Digest,
  mode: Schema.Literals(["new", "add"]),
});
export type RunInputs = typeof RunInputs.Type;

const PlannedStep = closedStruct({ id: Identifier, group: Schema.optionalKey(Identifier) });
export type PlannedStep = typeof PlannedStep.Type;

export const isExportDocument = (path: string) =>
  /^(?:README|LICENSE|CHANGELOG)(?:\.md|\.txt)?$/u.test(path) && !/[\p{Cc}\p{Cf}]/u.test(path);

export const isExportEmptyDirectory = (path: string) =>
  /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(path) && !/[\p{Cc}\p{Cf}]/u.test(path);

const ExportScope = closedStruct({
  allowed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  approvedFiles: Schema.optionalKey(Schema.Array(ProjectPath)),
  approvedEmptyDirectories: Schema.optionalKey(Schema.Array(ProjectPath)),
  excluded: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  protected: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

const Checkpoint = closedStruct({
  ref: Identifier,
  modes: Schema.Record(ProjectPath, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0o7777 }))),
  emptyDirectories: Schema.Array(ProjectPath),
  exportScope: Schema.optionalKey(ExportScope),
}).check(
  Schema.makeFilter(
    ({ modes, emptyDirectories, exportScope }) => {
      if (exportScope === undefined) return true;
      const { allowed, protected: withheld, approvedFiles, approvedEmptyDirectories } = exportScope;
      const directories = approvedEmptyDirectories ?? [];
      if (approvedFiles === undefined)
        return (
          approvedEmptyDirectories === undefined && allowed === 0 && withheld === Object.keys(modes).length
        );
      return (
        allowed > 0 &&
        withheld === 0 &&
        emptyDirectories.length === directories.length &&
        emptyDirectories.every((path, index) => path === directories[index]) &&
        approvedFiles.length + directories.length === allowed &&
        new Set([...approvedFiles, ...directories]).size === allowed &&
        directories.every((path) => {
          const mode = modes[path];
          return (
            isExportEmptyDirectory(path) &&
            Object.hasOwn(modes, path) &&
            mode !== undefined &&
            (mode & 0o7072) === 0o050
          );
        }) &&
        Object.keys(modes).length === allowed &&
        approvedFiles.every((path) => isExportDocument(path) && modes[path] === 0o644)
      );
    },
    { expected: "all captured entries accounted for by the recorded export scope" },
  ),
);
export type Checkpoint = typeof Checkpoint.Type;

const CompletedStep = closedStruct({ checkpoint: Checkpoint, createdPaths: Schema.Array(ProjectPath) });
const Resource = closedStruct({
  kind: Schema.Literals(["destination", "app", "volume"]),
  ref: Identifier,
});
type Resource = typeof Resource.Type;

const Restoration = closedStruct({ notRestored: Schema.Array(ProjectPath) });
type Restoration = typeof Restoration.Type;
const StepIndex = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Failure = closedStruct({
  stepIndex: StepIndex,
  reason: Schema.Literals(["step", "interrupted"]),
  exitCode: Schema.optionalKey(Schema.Int),
}).check(
  Schema.makeFilter(({ reason, exitCode }) => reason === "step" || exitCode === undefined, {
    expected: "an exit code only for an observed step failure",
  }),
);
const StepRestoration = closedStruct({
  index: StepIndex,
  checkpoint: Checkpoint,
});

const state = <P extends string, F extends Schema.Struct.Fields>(phase: P, fields: F) =>
  closedStruct({ phase: Schema.Literal(phase), ...fields });
const DeviceNumber = Schema.String.check(Schema.isPattern(/^(?:0|[1-9][0-9]{0,19})$/u));
const InodeNumber = Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,19}$/u));

const ProtectedCreateIntent = closedStruct({
  version: Schema.Literal(1),
  leaf: ProjectPath.check(Schema.isPattern(/^[^/]+$/u)),
  rootDevice: DeviceNumber,
  rootInode: InodeNumber,
  device: DeviceNumber,
  inode: InodeNumber,
});
export type ProtectedCreateIntent = typeof ProtectedCreateIntent.Type;

const JournalState = Schema.Union([
  state("planned", {}),
  state("captured", {}),
  state("export-running", {}),
  state("export-completed", {}),
  state("ready", {}),
  state("running", {
    checkpoint: Checkpoint,
    keepFailed: Schema.Boolean,
    protectedCreate: Schema.optionalKey(ProtectedCreateIntent),
  }),
  state("failed-kept", { checkpoint: Checkpoint, failure: Failure }),
  state("failed-pending", { checkpoint: Checkpoint, failure: Failure }),
  state("restoring-step", { target: StepRestoration, failure: Failure }),
  state("failed-restored", { receipt: Restoration, failure: Failure }),
  state("aborting", {}),
  state("completed", {}),
  state("aborted", { receipt: Restoration }),
]);
type JournalState = typeof JournalState.Type;
type Phase = JournalState["phase"];

// Decode the private proof record for inspection only. It grants no mutation authority.
const NativeIdentity = closedStruct({
  device: Schema.String.check(Schema.isPattern(/^(0|[1-9][0-9]*)$/u)),
  inode: Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/u)),
  birth: Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/u)),
});
const PublicationName = Schema.String.check(
  Schema.isPattern(/^(?!\.{1,2}$)(?!\.git$)[^/\\:\p{Cc}\p{Cf}]+$/iu),
);
const FilePublication = closedStruct({
  parent: NativeIdentity,
  root: Schema.optionalKey(NativeIdentity),
  staging: Schema.optionalKey(NativeIdentity),
  snapshot: Schema.optionalKey(
    closedStruct({
      root: NativeIdentity,
      entries: Schema.Array(
        closedStruct({
          path: ProjectPath,
          identity: NativeIdentity,
          kind: Schema.Literals(["file", "directory"]),
          modified: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
  files: Schema.Array(
    closedStruct({
      path: PublicationName,
      identity: Schema.optionalKey(NativeIdentity),
    }),
  ),
});

const ProtectedRootIntent = closedStruct({
  version: Schema.Literal(1),
  stage: Schema.String.check(Schema.isPattern(/^\.lando-empty-root-[a-zA-Z0-9]+$/u)),
  parentDevice: DeviceNumber,
  parentInode: InodeNumber,
  device: DeviceNumber,
  inode: InodeNumber,
});

const JournalFields = closedStruct({
  runId: Schema.String.check(Schema.isUUID()),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  destination: AbsolutePath,
  inputs: RunInputs,
  steps: Schema.Array(PlannedStep),
  state: JournalState,
  completed: Schema.Array(CompletedStep),
  initial: Schema.optionalKey(Checkpoint),
  ownedResources: Schema.Array(Resource),
  notRestored: Schema.Array(ProjectPath),
  publication: Schema.optionalKey(FilePublication),
  protectedStart: Schema.optionalKey(Schema.Literal("files-v1")),
  protectedRoot: Schema.optionalKey(ProtectedRootIntent),
  protectedCompletion: Schema.optionalKey(ProtectedCreateIntent),
});
const rewindIndex = (steps: readonly PlannedStep[], failedIndex: number): number => {
  const group = steps[failedIndex]?.group;
  return group === undefined ? failedIndex : steps.findIndex((step) => step.group === group);
};

const sameCheckpoint = (a: Checkpoint, b: Checkpoint): boolean =>
  a.ref === b.ref &&
  a.exportScope?.allowed === b.exportScope?.allowed &&
  a.exportScope?.excluded === b.exportScope?.excluded &&
  a.exportScope?.protected === b.exportScope?.protected &&
  a.emptyDirectories.length === b.emptyDirectories.length &&
  a.emptyDirectories.every((path, index) => path === b.emptyDirectories[index]) &&
  Object.keys(a.modes).length === Object.keys(b.modes).length &&
  Object.entries(a.modes).every(([path, mode]) => Object.hasOwn(b.modes, path) && b.modes[path] === mode);

const resourceKey = ({ kind, ref }: Resource): string => `${kind}:${ref}`;

const consistentJournal = (run: typeof JournalFields.Type): boolean => {
  const { state, steps } = run;
  const revision = run.revision - (run.protectedRoot === undefined ? 0 : 1);
  if (
    (run.protectedStart !== undefined || run.protectedRoot !== undefined) &&
    (run.inputs.mode !== "new" ||
      steps.length !== 1 ||
      steps[0]?.id !== "files" ||
      !["planned", "running", "completed"].includes(state.phase) ||
      revision < 0)
  )
    return false;
  const cursor = run.completed.length;
  const publication = run.publication;
  if (
    run.protectedStart !== undefined &&
    (cursor !== 0 ||
      publication !== undefined ||
      run.ownedResources.length !== 0 ||
      steps[0]?.group !== undefined ||
      (state.phase === "completed" && run.protectedCompletion === undefined))
  )
    return false;
  if (run.protectedCompletion !== undefined)
    return (
      state.phase === "completed" &&
      revision === 3 &&
      run.inputs.mode === "new" &&
      cursor === 0 &&
      steps.length === 1 &&
      steps[0]?.id === "files" &&
      steps[0].group === undefined &&
      publication === undefined &&
      run.initial?.exportScope?.allowed === 0 &&
      run.initial.exportScope.excluded === 0 &&
      run.initial.exportScope.protected === 0 &&
      Object.keys(run.initial.modes).length === 0 &&
      run.initial.emptyDirectories.length === 0 &&
      run.ownedResources.length === 0 &&
      run.notRestored.length === 0
    );
  if (state.phase === "running" && state.protectedCreate !== undefined) {
    return (
      revision === 2 &&
      run.inputs.mode === "new" &&
      cursor === 0 &&
      steps.length === 1 &&
      steps[0]?.id === "files" &&
      steps[0].group === undefined &&
      publication === undefined &&
      run.ownedResources.length === 0 &&
      run.notRestored.length === 0 &&
      run.initial !== undefined &&
      sameCheckpoint(run.initial, state.checkpoint) &&
      state.checkpoint.exportScope?.allowed === 0 &&
      state.checkpoint.exportScope.excluded === 0 &&
      state.checkpoint.exportScope.protected === 0 &&
      Object.keys(state.checkpoint.modes).length === 0 &&
      state.checkpoint.emptyDirectories.length === 0
    );
  }
  if (state.phase === "captured" || state.phase === "export-running" || state.phase === "export-completed")
    return (
      revision === (state.phase === "export-completed" ? 1 : 0) &&
      run.inputs.mode === "add" &&
      run.initial?.exportScope?.approvedFiles !== undefined &&
      (state.phase === "captured"
        ? steps.length === 0
        : steps.length === 1 && steps[0]?.id === "files" && steps[0].group === undefined) &&
      cursor === 0 &&
      publication === undefined &&
      run.ownedResources.length === 0 &&
      run.notRestored.length === 0
    );
  if (
    run.initial?.exportScope?.approvedFiles !== undefined ||
    run.completed.some(({ checkpoint }) => checkpoint.exportScope?.approvedFiles !== undefined) ||
    ((state.phase === "running" || state.phase === "failed-kept" || state.phase === "failed-pending") &&
      state.checkpoint.exportScope?.approvedFiles !== undefined) ||
    (state.phase === "restoring-step" && state.target.checkpoint.exportScope?.approvedFiles !== undefined)
  )
    return false;
  if (publication !== undefined) {
    const { root, staging, snapshot, files } = publication;
    if (
      run.inputs.mode !== "new" ||
      steps.length !== 1 ||
      steps[0]?.id !== "files" ||
      files.length === 0 ||
      new Set(files.map(({ path }) => path)).size !== files.length ||
      (root === undefined && (staging !== undefined || snapshot !== undefined)) ||
      (staging === undefined && files.some(({ identity }) => identity !== undefined))
    )
      return false;
  }
  if (new Set(steps.map(({ id }) => id)).size !== steps.length || cursor > steps.length) return false;
  if (run.inputs.mode === "add" && run.ownedResources.length > 0) return false;
  if (new Set(run.ownedResources.map(resourceKey)).size !== run.ownedResources.length) return false;

  // Before the first checkpoint there is no completed work, ownership or restoration to report.
  if (run.initial === undefined) {
    if (cursor > 0 || run.ownedResources.length > 0 || run.notRestored.length > 0) return false;
    switch (state.phase) {
      case "planned":
        return run.publication === undefined
          ? revision === 0
          : revision === (run.publication.root === undefined ? 0 : 1);
      case "completed":
        return revision === 1 && steps.length === 0;
      case "aborting":
        return revision === 1;
      case "aborted":
        return revision === 2 && state.receipt.notRestored.length === 0;
      default:
        return false;
    }
  }

  if (steps.length === 0 || revision <= 0 || state.phase === "planned") return false;
  if (revision === 1)
    return state.phase === "running" && cursor === 0 && sameCheckpoint(run.initial, state.checkpoint);
  if (state.phase === "failed-restored" || state.phase === "aborted") {
    const reported = new Set(run.notRestored);
    if (state.receipt.notRestored.some((path) => !reported.has(path))) return false;
  }
  switch (state.phase) {
    case "ready":
      return cursor > 0;
    case "completed":
      return cursor === steps.length;
    case "running":
      return cursor < steps.length;
    case "failed-kept":
    case "failed-pending":
      return cursor < steps.length && state.failure.stepIndex === cursor && state.failure.reason === "step";
    case "restoring-step": {
      if (cursor >= steps.length || state.failure.stepIndex !== cursor) return false;
      const index = rewindIndex(steps, cursor);
      const completed = run.completed[index];
      return (
        state.target.index === index &&
        (completed === undefined || sameCheckpoint(state.target.checkpoint, completed.checkpoint))
      );
    }
    case "failed-restored":
      return state.failure.stepIndex < steps.length && cursor === rewindIndex(steps, state.failure.stepIndex);
    case "aborting":
    case "aborted":
      return true;
  }
};

export const TemplateRunJournal = JournalFields.check(
  Schema.makeFilter(consistentJournal, { expected: "a consistent ordered template run journal" }),
);
export type TemplateRunJournal = typeof TemplateRunJournal.Type;
export type RunVersion = Pick<TemplateRunJournal, "runId" | "revision">;

export const TEMPLATE_RUN_JOURNAL_VERSION = 1;

export const templateRunTransitions = defineTransitions<"absent" | Phase>()({
  "capture-export": { from: ["absent"], to: "captured" },
  "begin-export-run": { from: ["absent"], to: "export-running" },
  "finish-export-run": { from: ["export-running"], to: "export-completed" },
  start: { from: ["absent"], to: "planned" },
  "record-protected-root": { from: ["planned"], to: "planned" },
  "begin-step": { from: ["planned", "ready", "failed-restored"], to: "running" },
  "record-protected-create-intent": { from: ["running"], to: "running" },
  "finish-protected-create": { from: ["running"], to: "completed" },
  "finish-step": { from: ["running"], to: "ready" },
  "keep-failure": { from: ["running"], to: "failed-kept" },
  "record-failure": { from: ["running"], to: "failed-pending" },
  "begin-step-restoration": { from: ["running", "failed-kept", "failed-pending"], to: "restoring-step" },
  "record-step-restoration": { from: ["restoring-step"], to: "failed-restored" },
  complete: { from: ["planned", "ready", "failed-restored"], to: "completed" },
  "begin-abort": {
    from: [
      "planned",
      "ready",
      "running",
      "failed-kept",
      "failed-pending",
      "restoring-step",
      "failed-restored",
    ],
    to: "aborting",
  },
  "record-abort-restoration": { from: ["aborting"], to: "aborted" },
  purge: { from: ["completed", "aborted"], to: "absent" },
});

const captureOnlyError = (destination: AbsolutePath) =>
  new TemplateRunStateError({
    destination,
    message: "This journal preserves an export checkpoint. The template cannot be resumed or rolled back.",
    remediation:
      "Use --inspect-checkpoint to verify it. Preserve the destination and its retained checkpoint.",
  });

export const heldPublicationError = (destination: AbsolutePath) =>
  new TemplateRunStateError({
    destination,
    message: "This template publication is held for safety. No files were restored.",
    remediation: "Keep the destination, staging data and journal together.",
  });

const heldProtectedRunError = (destination: AbsolutePath) =>
  new TemplateRunStateError({
    destination,
    message: "This protected run is held. The journal alone does not establish the destination outcome.",
    remediation: "Preserve the destination and journal for inspection.",
  });

export const runError = (destination: AbsolutePath, message: string) =>
  new TemplateRunStateError({
    destination,
    message,
    remediation:
      "Read the current template journal. Use --abort to roll back an unfinished run before changing inputs.",
  });

const sameInputs = (a: RunInputs, b: RunInputs): boolean =>
  a.templateDigest === b.templateDigest &&
  a.planDigest === b.planDigest &&
  a.answerDigest === b.answerDigest &&
  a.mode === b.mode;

export const sameVersion = (a: RunVersion, b: RunVersion): boolean =>
  a.runId === b.runId && a.revision === b.revision;

const versionOf = ({ runId, revision }: RunVersion): RunVersion => ({ runId, revision });

export type RunStart = { readonly inputs: RunInputs; readonly steps: readonly PlannedStep[] };

export const newRun = (
  destination: AbsolutePath,
  runId: string,
  { inputs, steps }: RunStart,
): TemplateRunJournal => ({
  runId,
  revision: 0,
  destination,
  inputs,
  steps,
  state: { phase: "planned" },
  completed: [],
  ownedResources: [],
  notRestored: [],
});

type CheckpointReceipt = {
  readonly observed: RunVersion;
  readonly step: string;
  readonly value: Checkpoint;
};
type RecoveryAction =
  | { readonly kind: "restore-step"; readonly checkpoint: Checkpoint; readonly rewindTo: number }
  | {
      readonly kind: "restore-run";
      readonly checkpoint?: Checkpoint;
      readonly ownedResources: readonly Resource[];
    };
export type DriftEvidence = {
  readonly observed: RunVersion;
  readonly action: RecoveryAction["kind"];
  readonly drift: "unchanged" | "changed" | "unverified";
};
export type RunRequest =
  | {
      readonly kind: "resume";
      readonly inputs: RunInputs;
      readonly keepFailed?: boolean;
      readonly checkpoint?: CheckpointReceipt;
    }
  | { readonly kind: "abort" };

export type EffectAction =
  | RecoveryAction
  | { readonly kind: "execute-step"; readonly step: PlannedStep; readonly checkpoint: Checkpoint }
  | { readonly kind: "cleanup"; readonly outcome: "completed" | "aborted" };

type AwaitingInput =
  | { readonly kind: "start" | "no-run" | "inputs-changed" }
  | { readonly kind: "checkpoint"; readonly step: PlannedStep; readonly observed: RunVersion }
  | {
      readonly kind: "recovery-blocked";
      readonly recovery: RecoveryAction;
      readonly observed: RunVersion;
      readonly drift: "changed" | "unverified";
    };

export type EffectReceipt =
  | {
      readonly kind: "step-completed";
      readonly createdPaths: readonly string[];
      readonly ownedResources?: readonly Resource[];
    }
  | {
      readonly kind: "step-failed";
      readonly exitCode?: number;
      readonly ownedResources?: readonly Resource[];
    }
  | { readonly kind: "restored"; readonly notRestored: readonly string[] }
  | { readonly kind: "cleaned" };

export type Change = {
  readonly operation: keyof typeof templateRunTransitions.edges;
  readonly next: TemplateRunJournal | null;
};

type Decision = { readonly action: EffectAction | AwaitingInput; readonly change?: Change };

const transition = (
  run: TemplateRunJournal,
  operation: Change["operation"],
  state: JournalState,
  update: Partial<Pick<TemplateRunJournal, "completed" | "initial" | "ownedResources" | "notRestored">> = {},
): Change => ({ operation, next: { ...run, ...update, revision: run.revision + 1, state } });

/** A whole-worktree checkpoint can also rewind intervening steps outside the failed group. */
const stepTarget = (run: TemplateRunJournal, checkpoint: Checkpoint): typeof StepRestoration.Type => {
  const cursor = run.completed.length;
  const index = rewindIndex(run.steps, cursor);
  return { index, checkpoint: run.completed[index]?.checkpoint ?? checkpoint };
};

const recovery = (
  run: TemplateRunJournal,
  action: RecoveryAction,
  evidence: DriftEvidence | undefined,
  change?: Change,
): Decision => {
  const checked =
    evidence !== undefined && sameVersion(run, evidence.observed) && evidence.action === action.kind;
  const drift = checked ? evidence.drift : "unverified";
  if (action.checkpoint === undefined || drift === "unchanged")
    return { action, ...(change === undefined ? {} : { change }) };
  return { action: { kind: "recovery-blocked", recovery: action, observed: versionOf(run), drift } };
};

export const planNext = (
  run: TemplateRunJournal | null,
  request: RunRequest,
  evidence?: DriftEvidence,
): Decision | TemplateRunStateError => {
  if (run === null) return { action: { kind: request.kind === "resume" ? "start" : "no-run" } };
  if (
    run.state.phase === "captured" ||
    run.state.phase === "export-running" ||
    run.state.phase === "export-completed"
  )
    return captureOnlyError(run.destination);
  if (run.state.phase === "running" && run.state.protectedCreate !== undefined)
    return new TemplateRunStateError({
      destination: run.destination,
      message: "Protected publication is unsettled. The destination was left untouched by recovery.",
      remediation: "Preserve the destination and journal for inspection.",
    });
  if (run.protectedStart !== undefined) return heldProtectedRunError(run.destination);
  if (
    run.publication !== undefined ||
    run.protectedCompletion !== undefined ||
    run.protectedRoot !== undefined
  )
    return heldPublicationError(run.destination);
  const current = run.state;
  if (current.phase === "completed" || current.phase === "aborted")
    return { action: { kind: "cleanup", outcome: current.phase } };

  if (request.kind === "abort") {
    return recovery(
      run,
      {
        kind: "restore-run",
        ...(run.initial === undefined ? {} : { checkpoint: run.initial }),
        ownedResources: run.ownedResources,
      },
      evidence,
      current.phase === "aborting" ? undefined : transition(run, "begin-abort", { phase: "aborting" }),
    );
  }

  if (current.phase === "aborting") {
    return runError(run.destination, "A whole-run abort is already in progress.");
  }
  if (!sameInputs(run.inputs, request.inputs)) return { action: { kind: "inputs-changed" } };
  switch (current.phase) {
    case "running":
    case "failed-pending":
    case "failed-kept":
    case "restoring-step": {
      const target =
        current.phase === "restoring-step" ? current.target : stepTarget(run, current.checkpoint);
      return recovery(
        run,
        { kind: "restore-step", checkpoint: target.checkpoint, rewindTo: target.index },
        evidence,
        current.phase === "restoring-step"
          ? undefined
          : transition(run, "begin-step-restoration", {
              phase: "restoring-step",
              target,
              failure:
                current.phase === "running"
                  ? { stepIndex: run.completed.length, reason: "interrupted" }
                  : current.failure,
            }),
      );
    }
    case "planned":
    case "ready":
    case "failed-restored": {
      const step = run.steps[run.completed.length];
      if (step === undefined)
        return {
          action: { kind: "cleanup", outcome: "completed" },
          change: transition(run, "complete", { phase: "completed" }),
        };

      const checkpoint = request.checkpoint;
      if (checkpoint === undefined) return { action: { kind: "checkpoint", step, observed: versionOf(run) } };
      if (!sameVersion(run, checkpoint.observed) || step.id !== checkpoint.step)
        return runError(
          run.destination,
          "This checkpoint was captured for a different step or journal revision.",
        );
      return {
        action: { kind: "execute-step", step, checkpoint: checkpoint.value },
        change: transition(
          run,
          "begin-step",
          {
            phase: "running",
            checkpoint: checkpoint.value,
            keepFailed: request.keepFailed ?? false,
          },
          { initial: run.initial ?? checkpoint.value },
        ),
      };
    }
  }
};

const collectPaths = (current: readonly string[], receipt: Restoration): readonly string[] =>
  [...new Set([...current, ...receipt.notRestored])].sort();

export const planReceipt = (
  run: TemplateRunJournal,
  receipt: EffectReceipt,
): Change | TemplateRunStateError => {
  if (
    run.state.phase === "captured" ||
    run.state.phase === "export-running" ||
    run.state.phase === "export-completed"
  )
    return captureOnlyError(run.destination);
  if (run.state.phase === "running" && run.state.protectedCreate !== undefined)
    return new TemplateRunStateError({
      destination: run.destination,
      message: "Protected publication is unsettled. The destination was left untouched by recovery.",
      remediation: "Preserve the destination and journal for inspection.",
    });
  if (run.protectedStart !== undefined) return heldProtectedRunError(run.destination);
  if (
    run.publication !== undefined ||
    run.protectedCompletion !== undefined ||
    run.protectedRoot !== undefined
  )
    return heldPublicationError(run.destination);
  const current = run.state;
  if (current.phase === "running" && (receipt.kind === "step-completed" || receipt.kind === "step-failed")) {
    const reported = receipt.ownedResources ?? [];
    if (reported.length > 0 && run.inputs.mode !== "new")
      return runError(run.destination, "Whole-run teardown ownership applies only to a new-project run.");
    const ownedResources = [
      ...new Map([...run.ownedResources, ...reported].map((item) => [resourceKey(item), item])).values(),
    ];
    if (receipt.kind === "step-completed") {
      return transition(
        run,
        "finish-step",
        { phase: "ready" },
        {
          ownedResources,
          completed: [
            ...run.completed,
            { checkpoint: current.checkpoint, createdPaths: receipt.createdPaths },
          ],
        },
      );
    }
    const failure = {
      stepIndex: run.completed.length,
      reason: "step" as const,
      ...(receipt.exitCode === undefined ? {} : { exitCode: receipt.exitCode }),
    };
    return current.keepFailed
      ? transition(
          run,
          "keep-failure",
          { phase: "failed-kept", checkpoint: current.checkpoint, failure },
          { ownedResources },
        )
      : transition(
          run,
          "record-failure",
          { phase: "failed-pending", checkpoint: current.checkpoint, failure },
          { ownedResources },
        );
  }

  if (receipt.kind === "restored") {
    const restoration = { notRestored: receipt.notRestored };
    const notRestored = collectPaths(run.notRestored, restoration);
    if (current.phase === "restoring-step") {
      return transition(
        run,
        "record-step-restoration",
        { phase: "failed-restored", failure: current.failure, receipt: restoration },
        {
          completed: run.completed.slice(0, current.target.index),
          notRestored,
        },
      );
    }
    if (current.phase === "aborting")
      return transition(
        run,
        "record-abort-restoration",
        { phase: "aborted", receipt: restoration },
        { notRestored },
      );
  }

  if (receipt.kind === "cleaned" && (current.phase === "completed" || current.phase === "aborted"))
    return { operation: "purge", next: null };

  return runError(run.destination, "This receipt does not match the outstanding template run action.");
};
