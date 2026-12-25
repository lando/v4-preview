import { type Context, Effect, Fiber, Result } from "effect";
import { mapFailures } from "../command-result/failure.ts";

import type { ManagedFileError } from "../errors/index.ts";
import type {
  AbsolutePath,
  ManagedFile,
  ManagedFilePlan,
  ManagedFileResult,
  PortablePath,
} from "../schema/index.ts";
import type { LandoEvent, ManagedFileService } from "../services/index.ts";
import { ContractFailure } from "./_shared.ts";

const managedFileContractFailure = (assertion: string, details?: unknown): ContractFailure =>
  new ContractFailure({
    message: `ManagedFileService contract failed: ${assertion}`,
    assertion,
    details,
  });

const requireManagedFileContract = (condition: boolean, assertion: string, details?: unknown) =>
  condition ? Effect.void : Effect.fail(managedFileContractFailure(assertion, details));

const MANAGED_FILE_CONTRACT_OWNER = "contract";

/**
 * A backend-agnostic view of a `ManagedFileService` implementation driven by
 * the contract suite.
 */
export interface ManagedFileContractHarness {
  readonly name?: string;
  readonly service: Context.Service.Shape<typeof ManagedFileService>;
  readonly base: AbsolutePath;
  readonly read: (path: PortablePath) => Effect.Effect<string | null>;
  readonly seed: (path: PortablePath, content: string) => Effect.Effect<void>;
  readonly events: () => Effect.Effect<ReadonlyArray<LandoEvent>>;
}

const MANAGED_FILE_CONTRACT_FORMATS = [
  { format: "text", ext: "txt", content: { kind: "text", value: "alpha=1\n" } },
  { format: "env", ext: "env", content: { kind: "structured", data: { ALPHA: "1" } } },
  { format: "json", ext: "json", content: { kind: "structured", data: { alpha: 1 } } },
  { format: "yaml", ext: "yaml", content: { kind: "structured", data: { alpha: 1 } } },
  { format: "javascript", ext: "js", content: { kind: "text", value: "export const alpha = 1;\n" } },
  { format: "typescript", ext: "ts", content: { kind: "text", value: "export const alpha = 1;\n" } },
] as const;

const managedContractTextFile = (
  path: string,
  value: string,
  overrides: Partial<ManagedFile> = {},
): ManagedFile => ({
  id: `contract:${path}`,
  owner: MANAGED_FILE_CONTRACT_OWNER,
  path: path as PortablePath,
  mode: "file",
  format: "text",
  content: { kind: "text", value },
  ...overrides,
});

/**
 * Run the `ManagedFileService` contract assertions against a harness:
 * plan/apply parity, updates, skip-unchanged, user-edit conflict, path
 * containment, marker-removal adoption and recreate-after-delete, cross-owner
 * refusal, remove idempotency, per-format marker round-trip, block mode
 * idempotency, interruption atomicity, and secret-free lifecycle events.
 */
export const runManagedFileContract = Effect.fnUntraced(function* (
  harness: ManagedFileContractHarness,
): Effect.fn.Return<void, ContractFailure> {
  const service = harness.service;
  const apply = (files: ReadonlyArray<ManagedFile>): Effect.Effect<ManagedFileResult, ManagedFileError> =>
    Effect.scoped(service.apply(files));
  const failWith =
    (assertion: string) =>
    (cause: unknown): ContractFailure =>
      managedFileContractFailure(assertion, cause);

  // 1. plan agrees with apply on create.
  const createFile = managedContractTextFile("create.txt", "v1\n");
  const plan: ManagedFilePlan = yield* service
    .plan([createFile])
    .pipe(mapFailures(failWith("plan resolves for a new file")));
  const created = yield* apply([createFile]).pipe(mapFailures(failWith("apply creates a new file")));
  yield* requireManagedFileContract(
    plan.entries[0]?.action === "create" && created.entries[0]?.action === "create",
    "plan and apply agree the first write is a create",
    { plan: plan.entries, apply: created.entries },
  );
  const createdContent = yield* harness.read("create.txt" as PortablePath);
  yield* requireManagedFileContract(
    createdContent !== null,
    "the created file exists in the working tree",
    createdContent,
  );

  // 2. update replaces prior content when unmodified.
  const updateFile = managedContractTextFile("create.txt", "v2\n");
  const updated = yield* apply([updateFile]).pipe(mapFailures(failWith("apply updates a managed file")));
  yield* requireManagedFileContract(
    updated.entries[0]?.action === "update",
    "changed content yields an update",
    updated.entries,
  );
  const updatedContent = yield* harness.read("create.txt" as PortablePath);
  yield* requireManagedFileContract(
    updatedContent?.includes("v2") === true && updatedContent.includes("v1") === false,
    "an update replaces the prior managed content",
    updatedContent,
  );

  // 3. identical re-apply is skip-unchanged.
  const skipped = yield* apply([updateFile]).pipe(mapFailures(failWith("re-apply resolves")));
  yield* requireManagedFileContract(
    skipped.entries[0]?.action === "skip-unchanged",
    "an identical re-apply is skip-unchanged",
    skipped.entries,
  );

  // 4. an in-place user edit (marker retained, body edited) is a conflict.
  yield* harness.seed("create.txt" as PortablePath, `${updatedContent ?? ""}tampered\n`);
  const conflicted = yield* apply([updateFile]).pipe(
    mapFailures(failWith("apply over a user edit resolves")),
  );
  yield* requireManagedFileContract(
    conflicted.entries[0]?.action === "conflict",
    "an in-place user edit is reported as a conflict",
    conflicted.entries,
  );

  // 5. a path escaping the base is rejected with reason "path".
  const escapeFile = managedContractTextFile("../escape.txt", "nope\n");
  const escapeResult = yield* Effect.result(apply([escapeFile]));
  yield* requireManagedFileContract(
    Result.isFailure(escapeResult) && escapeResult.failure.reason === "path",
    "a path escaping the base is rejected with reason path",
    escapeResult,
  );

  // 6. removing the marker adopts the file (skip-adopted) without overwriting it.
  const adoptFile = managedContractTextFile("adopt.txt", "a1\n");
  yield* apply([adoptFile]).pipe(mapFailures(failWith("apply creates the adopt fixture")));
  yield* harness.seed("adopt.txt" as PortablePath, "user-owned\n");
  const skipAdopted = yield* apply([adoptFile]).pipe(
    mapFailures(failWith("re-apply after marker removal resolves")),
  );
  yield* requireManagedFileContract(
    skipAdopted.entries[0]?.action === "skip-adopted",
    "removing the ownership marker adopts the file",
    skipAdopted.entries,
  );
  const adoptedBody = yield* harness.read("adopt.txt" as PortablePath);
  yield* requireManagedFileContract(
    adoptedBody === "user-owned\n",
    "adopted file bytes remain untouched",
    adoptedBody,
  );

  // 7. cross-owner write is refused inline with conflict.
  const foreignFile = managedContractTextFile("create.txt", "hijack\n", { owner: "other-owner" });
  const foreignResult = yield* Effect.result(apply([foreignFile]));
  yield* requireManagedFileContract(
    Result.isFailure(foreignResult) && foreignResult.failure.reason === "conflict",
    "writing to a file owned by another owner fails with conflict",
    foreignResult,
  );

  // 8. remove deletes an owned file; repeat remove is a no-op.
  const removeFile = managedContractTextFile("remove.txt", "x1\n");
  yield* apply([removeFile]).pipe(mapFailures(failWith("apply creates the remove fixture")));
  const removed = yield* service
    .remove({ owner: MANAGED_FILE_CONTRACT_OWNER, path: "remove.txt" as PortablePath })
    .pipe(mapFailures(failWith("remove resolves")));
  yield* requireManagedFileContract(
    removed.entries.length >= 1,
    "remove reports the removed entry",
    removed.entries,
  );
  const afterRemove = yield* harness.read("remove.txt" as PortablePath);
  yield* requireManagedFileContract(
    afterRemove === null,
    "a removed managed file is gone from the working tree",
    afterRemove,
  );
  const removeAgain = yield* service
    .remove({ owner: MANAGED_FILE_CONTRACT_OWNER, path: "remove.txt" as PortablePath })
    .pipe(mapFailures(failWith("a repeat remove resolves")));
  yield* requireManagedFileContract(
    removeAgain.entries.length === 0,
    "removing an already-removed file is a no-op",
    removeAgain.entries,
  );

  // 9. ownership marker round-trips per supported format.
  for (const spec of MANAGED_FILE_CONTRACT_FORMATS) {
    const formatPath = `marker-${spec.format}.${spec.ext}`;
    const formatFile: ManagedFile = {
      id: `contract:fmt:${spec.format}`,
      owner: MANAGED_FILE_CONTRACT_OWNER,
      path: formatPath as PortablePath,
      mode: "file",
      format: spec.format,
      content: spec.content,
    };
    const createdFormat = yield* apply([formatFile]).pipe(
      mapFailures(failWith(`apply creates a ${spec.format} file`)),
    );
    yield* requireManagedFileContract(
      createdFormat.entries[0]?.action === "create",
      `format ${spec.format} is created`,
      createdFormat.entries,
    );
    const reappliedFormat = yield* apply([formatFile]).pipe(
      mapFailures(failWith(`re-apply for a ${spec.format} file resolves`)),
    );
    yield* requireManagedFileContract(
      reappliedFormat.entries[0]?.action === "skip-unchanged",
      `format ${spec.format} marker round-trips to skip-unchanged`,
      reappliedFormat.entries,
    );
  }

  // 10. block mode creates/updates idempotently and preserves surrounding user content.
  const blockFile = managedContractTextFile("block.txt", "managed block line\n", {
    mode: "block",
    marker: "contract-block",
  });
  const blockFirst = yield* apply([blockFile]).pipe(mapFailures(failWith("apply inserts a managed block")));
  yield* requireManagedFileContract(
    blockFirst.entries[0]?.action === "create",
    "the first block apply creates the fenced region",
    blockFirst.entries,
  );
  const blockCreated = yield* harness.read("block.txt" as PortablePath);
  yield* harness.seed(
    "block.txt" as PortablePath,
    `# user header line\n${blockCreated ?? ""}# user footer line\n`,
  );
  const blockReapply = yield* apply([blockFile]).pipe(
    mapFailures(failWith("re-apply of a managed block resolves")),
  );
  yield* requireManagedFileContract(
    blockReapply.entries[0]?.action === "skip-unchanged",
    "block mode re-apply is idempotent (skip-unchanged)",
    blockReapply.entries,
  );
  const blockContent = yield* harness.read("block.txt" as PortablePath);
  const fenceOpens = (blockContent ?? "").split(">>> lando:contract-block").length - 1;
  yield* requireManagedFileContract(
    fenceOpens === 1 &&
      (blockContent ?? "").includes("user header line") &&
      (blockContent ?? "").includes("user footer line"),
    "block mode keeps exactly one fenced region and preserves user content",
    { fenceOpens, blockContent },
  );

  // 11. interrupted update leaves the file fully old or fully new (never torn).
  const atomicFile = managedContractTextFile("atomic.txt", "alpha\n");
  yield* apply([atomicFile]).pipe(mapFailures(failWith("apply creates the atomic fixture")));
  const atomicBeta = managedContractTextFile("atomic.txt", "beta\n");
  yield* apply([atomicBeta]).pipe(mapFailures(failWith("apply updates the atomic fixture")));
  const beforeInterrupt = yield* harness.read("atomic.txt" as PortablePath);
  const atomicGamma = managedContractTextFile("atomic.txt", "gamma\n");
  const fiber = yield* Effect.forkChild(apply([atomicGamma]));
  yield* Fiber.interrupt(fiber);
  const afterInterrupt = yield* harness.read("atomic.txt" as PortablePath);
  const interruptedFileIsTorn =
    afterInterrupt === null ||
    !afterInterrupt.endsWith("\n") ||
    (afterInterrupt !== beforeInterrupt &&
      !(afterInterrupt.includes("gamma") && !afterInterrupt.includes("beta")));
  yield* requireManagedFileContract(
    !interruptedFileIsTorn,
    "an interrupted update leaves the file fully old or fully new, never torn",
    { beforeInterrupt, afterInterrupt },
  );

  // 12. secret content never leaks into emitted lifecycle events.
  const secret = "ULW-MANAGED-SECRET-d41d8cd9f00b204e";
  const secretFile = managedContractTextFile("secret.txt", `token=${secret}\n`);
  yield* apply([secretFile]).pipe(mapFailures(failWith("apply of a secret-bearing file resolves")));
  const emitted = yield* harness.events();
  yield* requireManagedFileContract(emitted.length > 0, "apply emits lifecycle events", emitted.length);
  yield* requireManagedFileContract(
    !JSON.stringify(emitted).includes(secret),
    "a secret in managed content never appears in an emitted event",
    { sampleEvent: emitted[0] },
  );
});
