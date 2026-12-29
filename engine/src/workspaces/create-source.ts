import { Effect, Schema } from "effect";
import type { AdmissionInput, CreatePreparation } from "./admission.ts";
import type { BundleReceiver, WorkspaceGitCapability } from "./capabilities.ts";
import { WorkspaceCommit, type WorkspaceIntent } from "./intent.ts";
import type { TargetBucket } from "./journal.ts";
import { failureError, unavailable, uncertain } from "./receipts.ts";
import { offerIn } from "./selectors.ts";
import type { TargetJournal, TargetState, TargetWorkspace } from "./state.ts";
import type { TargetLocks } from "./target-locks.ts";
import { checkpointReceipt } from "./target-response.ts";
import { workflowSteps } from "./target-workflow.ts";

export const prepareCreate = Effect.fnUntraced(function* (
  input: AdmissionInput & {
    readonly intent: Extract<WorkspaceIntent, { method: "create" }>;
  },
  options: {
    readonly bucket: TargetBucket;
    readonly state: TargetState;
    readonly resume?: {
      readonly workspace: TargetWorkspace;
      readonly journal: TargetJournal;
      readonly requireWorkspaceTrust: boolean;
      readonly agentAllowed: boolean;
    };
    readonly git: WorkspaceGitCapability;
    readonly locks: TargetLocks;
    readonly receive?: BundleReceiver;
  },
): Effect.fn.Return<
  CreatePreparation,
  import("./capabilities.ts").WorkspaceTargetError,
  import("effect").Scope.Scope
> {
  const { intent, origin } = input;
  const offer = origin.origin === "ssh" ? offerIn(options.state, intent.scope.offer) : undefined;
  const repository =
    options.resume?.workspace.repository ??
    offer?.repository ??
    (origin.origin === "native" && origin.repositoryRoot !== undefined
      ? yield* options.git.repository(origin.repositoryRoot)
      : undefined);
  if (repository === undefined) return yield* failureError({ tag: "source", reason: "not-a-repository" });
  const resume = options.resume;
  if (resume && workflowSteps(resume.journal.workflow)[resume.journal.completed.length] !== "import") {
    return { repository, source: "recorded" };
  }
  const needed = yield* options.locks.repository(
    repository.commonDir,
    "shared",
    Effect.gen(function* () {
      const entry = resume?.journal.pending;
      if (resume && entry?.step === "import") {
        const evidence = yield* Effect.scoped(
          options.git.evidence({
            workspace: resume.workspace,
            entry: { ...entry, step: "import" },
            intent,
            origin,
            requireWorkspaceTrust: resume.requireWorkspaceTrust,
            agentAllowed: resume.agentAllowed,
          }),
        );
        switch (evidence.outcome) {
          case "complete":
            return { _tag: "Proven" } as const;
          case "unknown":
            return yield* uncertain(yield* checkpointReceipt(options.bucket, input));
          case "not-applied":
            break;
        }
      }
      return { _tag: "Source", source: yield* options.git.probeSource(repository, intent.commit) } as const;
    }),
  );
  if (needed._tag === "Proven") return { repository, source: "recorded" };
  const { source } = needed;
  if (source.objects === "present") return { repository, source: "present" };
  if (intent.noTransfer) return yield* failureError({ tag: "source", reason: "commit-missing" });
  if (options.receive === undefined) return yield* unavailable();
  const transfer = {
    have: source.have.filter(Schema.is(WorkspaceCommit)).slice(0, 64),
    maxBundleBytes: Math.min(intent.maxTransferBytes, offer?.maxTransferBytes ?? intent.maxTransferBytes),
    stage: yield* options.locks.transients.stage,
  };
  const manifest = yield* options.receive(transfer);
  if (
    !Number.isSafeInteger(manifest.bytes) ||
    manifest.bytes < 1 ||
    !/^[0-9a-f]{64}$/u.test(manifest.sha256)
  ) {
    return yield* failureError({ tag: "source", reason: "invalid-bundle" });
  }
  if (manifest.bytes > transfer.maxBundleBytes)
    return yield* failureError({ tag: "source", reason: "too-large" });
  const quarantine = yield* options.locks.repository(
    repository.commonDir,
    "shared",
    options.git.quarantine({ repository, intent, transfer, manifest }),
  );
  return { repository, source: "quarantined", quarantine };
});
