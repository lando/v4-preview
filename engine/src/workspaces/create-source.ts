import { Effect, Schema } from "effect";
import type { AdmissionInput, CreatePreparation } from "./admission.ts";
import type { BundleReceiver, WorkspaceGitCapability, WorkspaceLifecycleCapability } from "./capabilities.ts";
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
    readonly lifecycle: WorkspaceLifecycleCapability;
    readonly locks: Pick<TargetLocks, "transients">;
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
  if (resume) {
    const { journal, workspace, requireWorkspaceTrust, agentAllowed } = resume;
    if (workflowSteps.create[journal.completed.length] !== "checkout")
      return { repository, source: "recorded" };
    const entry = journal.pending;
    if (entry?.step === "checkout") {
      const evidence = yield* Effect.scoped(
        options.lifecycle.evidence({
          workspace,
          entry: { ...entry, step: "checkout" },
          intent,
          origin,
          requireWorkspaceTrust,
          agentAllowed,
        }),
      );
      switch (evidence.outcome) {
        case "complete":
          return { repository, source: "recorded" };
        case "unknown":
          return yield* uncertain(yield* checkpointReceipt(options.bucket, input));
        case "not-applied":
        case "incomplete":
          break;
      }
    }
  }
  const source = yield* options.git.probeSource(repository, intent.commit);
  if (source.objects === "present") return { repository, source: "present" };
  if (intent.noTransfer) return yield* failureError({ tag: "source", reason: "commit-missing" });
  if (options.receive === undefined) return yield* unavailable();
  const { receive } = options;
  const upload = Effect.fnUntraced(function* (have: readonly string[]) {
    const transfer = {
      have,
      maxBundleBytes: Math.min(intent.maxTransferBytes, offer?.maxTransferBytes ?? intent.maxTransferBytes),
      stage: yield* options.locks.transients.stage,
    };
    const manifest = yield* receive(transfer);
    if (
      !Number.isSafeInteger(manifest.bytes) ||
      manifest.bytes < 1 ||
      !/^[0-9a-f]{64}$/u.test(manifest.sha256)
    ) {
      return yield* failureError({ tag: "source", reason: "invalid-bundle" });
    }
    if (manifest.bytes > transfer.maxBundleBytes)
      return yield* failureError({ tag: "source", reason: "too-large" });
    return yield* options.git.quarantine({ repository, intent, transfer, manifest });
  });
  const have = source.have.filter(Schema.is(WorkspaceCommit)).slice(0, 64);
  const quarantine = yield* upload(have).pipe(
    // A shallow or partial clone can hold a commit without everything behind it.
    Effect.catchIf(
      (error) => have.length > 0 && error._tag === "WorkspaceSourceError" && error.reason === "base-missing",
      () => upload([]),
    ),
  );
  return { repository, source: "quarantined", quarantine };
});
