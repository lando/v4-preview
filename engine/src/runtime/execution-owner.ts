import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isPathWithin } from "@lando/paths";
import { ExecutionPolicyError, ExecutionSessionClosedError } from "@lando/sdk/errors";
import {
  type ExecutionObservation,
  type ExecutionObservationSnapshot,
  ExecutionOperationMetadata,
  type ExecutionSessionOptions,
} from "@lando/sdk/execution";
import { RuntimeCwd } from "@lando/sdk/services";
import { Cause, Context, DateTime, Effect, Exit, Fiber, Schema, Scope, type Tracer } from "effect";
import { provideRuntime, runtimeServiceContext } from "./observability.ts";

const workspaceDenied = () =>
  new ExecutionPolicyError({
    message: "The execution workspace is unavailable or outside the permitted source roots.",
    remediation: "Choose an existing absolute workspace directory under an explicitly granted source root.",
  });

const closed = () =>
  new ExecutionSessionClosedError({
    message: "The execution owner is closed.",
    remediation: "Open a new execution session before running another operation.",
  });

const directory = (path: string) =>
  Effect.tryPromise({
    try: async () => {
      if (!isAbsolute(path)) return;
      const canonical = await realpath(path);
      const info = await stat(canonical, { bigint: true });
      if (info.isDirectory()) return { canonical, device: info.dev, inode: info.ino };
    },
    catch: workspaceDenied,
  }).pipe(
    Effect.flatMap((value) => (value === undefined ? Effect.fail(workspaceDenied()) : Effect.succeed(value))),
  );

type DecodedOptions = typeof ExecutionSessionOptions.Type;
type Directory = Effect.Success<ReturnType<typeof directory>>;
const sameDirectory = (a: Directory, b: Directory) =>
  a.canonical === b.canonical && a.device === b.device && a.inode === b.inode;

const readMetadata = Schema.decodeUnknownEffect(ExecutionOperationMetadata);

const metadataDenied = () =>
  new ExecutionPolicyError({
    message: "The execution operation metadata is invalid.",
    remediation: "Provide a short nonsecret name and optional source identity.",
  });

/** Private carrier for one built-in handler. No policy-gated execution methods are installed here. */
export const retainExecutionOwner = Effect.fnUntraced(function* <Input, A, E, R>(
  options: DecodedOptions,
  handle: (input: Input) => Effect.Effect<A, E, R>,
) {
  const { workspaceRoot } = options;
  const roots = [...options.policy.sourceRoots];
  const capacity = options.observationRecords ?? options.policy.observationRecords;
  if (capacity > options.policy.observationRecords)
    return yield* new ExecutionPolicyError({
      message: "The requested observation count exceeds execution policy.",
      remediation: "Request at most the policy observation limit.",
    });
  const currentRuntime = yield* Effect.context<Exclude<R, Scope.Scope | RuntimeCwd | Tracer.ParentSpan>>();
  const runtime = runtimeServiceContext(Context.omit(Scope.Scope, RuntimeCwd)(currentRuntime));
  const owner = yield* Effect.scope;
  if (owner.state._tag === "Closed") return yield* closed();
  if (owner.strategy !== "sequential")
    return yield* new ExecutionPolicyError({
      message: "The execution owner requires a sequential release scope.",
      remediation: "Acquire the retained runtime and its owner inside the same sequential scope.",
    });
  const workspace = yield* directory(workspaceRoot);
  let grant: { path: string; pinned: Directory } | undefined;
  for (const path of roots) {
    if (!isAbsolute(path) || !isPathWithin(path, workspaceRoot)) continue;
    const pinned = yield* directory(path).pipe(Effect.orElseSucceed(() => undefined));
    if (pinned !== undefined && isPathWithin(pinned.canonical, workspace.canonical)) {
      grant = { path, pinned };
      break;
    }
  }
  if (grant === undefined) return yield* workspaceDenied();
  const { path, pinned } = grant;
  // The worker scope registers after the retained services, so reverse-order release drains it first.
  const workers = yield* Scope.fork(owner, "parallel");
  const isOpen = () => owner.state._tag !== "Closed" && workers.state._tag !== "Closed";
  const ensureOpen = Effect.suspend(() => (isOpen() ? Effect.void : Effect.fail(closed())));
  yield* ensureOpen;
  const id = crypto.randomUUID();
  const slots: ExecutionObservation[] = [];
  let oldest = 0;
  let droppedRecords = 0;
  const append = (record: ExecutionObservation) =>
    Effect.sync(() => {
      if (slots.length < capacity) {
        slots.push(record);
      } else {
        droppedRecords += 1;
        if (capacity === 0) return;
        slots[oldest] = record;
        oldest = (oldest + 1) % capacity;
      }
    });
  return {
    id,
    observations: Effect.suspend(() => {
      if (!isOpen()) return Effect.fail(closed());
      // Keep the open check and detached copy in the same synchronous turn.
      const snapshot: ExecutionObservationSnapshot = {
        records: [...slots.slice(oldest), ...slots.slice(0, oldest)].map((record) => ({
          ...record,
          metadata: { ...record.metadata },
          startedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(record.startedAt)),
          finishedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(record.finishedAt)),
        })),
        droppedRecords,
      };
      return Effect.succeed(snapshot);
    }),
    invoke: (metadata: ExecutionOperationMetadata, input: Input) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* ensureOpen;
          const { name, source } = yield* readMetadata(metadata).pipe(
            Effect.catch(() => Effect.fail(metadataDenied())),
          );
          const safeMetadata = { name, ...(source === undefined ? {} : { source }) };
          const work = Effect.gen(function* () {
            yield* ensureOpen;
            if (
              !sameDirectory(pinned, yield* directory(path)) ||
              !sameDirectory(workspace, yield* directory(workspaceRoot)) ||
              !sameDirectory(workspace, yield* directory(workspace.canonical))
            )
              return yield* workspaceDenied();

            return yield* Effect.uninterruptibleMask((admitted) =>
              Effect.gen(function* () {
                yield* ensureOpen;
                const correlation = {
                  sessionId: id,
                  operationId: crypto.randomUUID(),
                  metadata: safeMetadata,
                  startedAt: yield* DateTime.now,
                };
                const invocation = Effect.scoped(
                  provideRuntime(
                    Effect.suspend(() => handle(input)).pipe(
                      Effect.provideService(RuntimeCwd, workspace.canonical),
                    ),
                    runtime,
                  ),
                );
                return yield* admitted(invocation).pipe(
                  Effect.onExit((exit) =>
                    DateTime.now.pipe(
                      Effect.flatMap((finishedAt) =>
                        append({
                          ...correlation,
                          finishedAt,
                          outcome: Exit.isSuccess(exit)
                            ? "succeeded"
                            : Cause.hasInterruptsOnly(exit.cause)
                              ? "cancelled"
                              : "failed",
                        }),
                      ),
                    ),
                  ),
                );
              }),
            );
          });
          const fiber = yield* Effect.forkIn(restore(work), workers);
          return yield* restore(Fiber.join(fiber)).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)));
        }),
      ),
  };
});
