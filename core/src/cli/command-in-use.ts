import { resolveLandoRoots } from "@lando/paths";
import { PathsService } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { CliInvocation, type CliInvocationContext } from "../runtime/invocation-context";
import { BUILT_IN_COMMAND_META_BY_ID } from "./built-in-command-meta";
import type { CliInvocationSnapshot } from "./command-lifecycle";
import { isLifecyclePreview } from "./lifecycle-preview";

export const withCommandInUse = <A, E, R>(
  { commandId, flags }: Pick<CliInvocationSnapshot, "commandId" | "flags">,
  body: Effect.Effect<A, E, R>,
  context?: CliInvocationContext,
) => {
  // A preview writes nothing, not even the lock file.
  if (isLifecyclePreview(commandId, flags)) return body;
  const meta = BUILT_IN_COMMAND_META_BY_ID[commandId];
  if ((meta?.inUseLock ?? (meta?.bootstrap === "none" ? "skip" : "shared")) === "skip") return body;
  return withUserDataInUse(body, context);
};

export const withUserDataInUse = Effect.fnUntraced(function* <A, E, R>(
  body: Effect.Effect<A, E, R>,
  context?: CliInvocationContext,
) {
  const paths = yield* Effect.serviceOption(PathsService);
  const { env, coldConfig } = context ?? (yield* CliInvocation);
  let root: string;
  try {
    root = Option.isSome(paths)
      ? paths.value.roots.userDataRoot
      : resolveLandoRoots({ env, coldConfig }, ["userDataRoot"]).userDataRoot;
  } catch (cause) {
    if (!(cause instanceof Error)) throw cause;
    // Bootstrap owns config-root errors, including their source and remediation.
    return yield* body;
  }
  const { withLandoInUse } = yield* Effect.promise(() => import("@lando/state-store/in-use-lock"));
  return yield* withLandoInUse(root, body);
});
