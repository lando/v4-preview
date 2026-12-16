import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isPathWithin } from "@lando/paths";
import { ExecutionPolicyError, ExecutionSessionClosedError } from "@lando/sdk/errors";
import type { ExecutionSessionOptions } from "@lando/sdk/execution";
import { RuntimeCwd } from "@lando/sdk/services";
import { Context, Effect, Fiber, Scope, type Tracer } from "effect";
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

/** Private carrier for one built-in handler. No policy-gated execution methods are installed here. */
export const retainExecutionOwner = Effect.fnUntraced(function* <Input, A, E, R>(
  options: DecodedOptions,
  handle: (input: Input) => Effect.Effect<A, E, R>,
) {
  const { workspaceRoot } = options;
  const roots = [...options.policy.sourceRoots];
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
  const ensureOpen = Effect.suspend(() =>
    owner.state._tag === "Closed" || workers.state._tag === "Closed" ? Effect.fail(closed()) : Effect.void,
  );
  yield* ensureOpen;
  return {
    invoke: (input: Input) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* ensureOpen;
          const work = Effect.scoped(
            Effect.gen(function* () {
              yield* ensureOpen;
              if (
                !sameDirectory(pinned, yield* directory(path)) ||
                !sameDirectory(workspace, yield* directory(workspaceRoot)) ||
                !sameDirectory(workspace, yield* directory(workspace.canonical))
              )
                return yield* workspaceDenied();
              yield* ensureOpen;
              return yield* provideRuntime(
                Effect.suspend(() => handle(input)).pipe(
                  Effect.provideService(RuntimeCwd, workspace.canonical),
                ),
                runtime,
              );
            }),
          );
          const fiber = yield* Effect.forkIn(restore(work), workers);
          return yield* restore(Fiber.join(fiber)).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)));
        }),
      ),
  };
});
