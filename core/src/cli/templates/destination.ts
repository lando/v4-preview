import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { canonicalMissingAppRoot } from "@lando/engine/operations/app-mutation-lock";
import { discoverForOperation } from "@lando/landofile/operation-discovery";
import { inspectNewDestination } from "@lando/managed-file/staged-create";
import { isPathWithin } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { TemplateTargetError } from "@lando/sdk/errors";
import { InteractionService } from "@lando/sdk/services";
import { Effect } from "effect";
import { inspectInitOutputPath, observeInitDestinationAnchor } from "../../recipes/init-pipeline/files";
import { type TemplateDirectoryIdentity, observeDestination, sameDestination } from "./files";

export interface DestinationTarget {
  readonly policy: "canonical" | "strict";
  readonly requested: string;
  readonly root: string;
  /** A folder that holds only what a killed create left behind is `empty`. */
  readonly occupancy: "missing" | "empty" | "occupied";
  readonly identity: TemplateDirectoryIdentity | undefined;
  readonly anchor: { readonly path: string; readonly dev: number; readonly ino: number };
}

const reservedDestination = /(?:^|[/\\])(?:\.git|\.lando[/\\]scripts)(?:[/\\]|$)|[\p{Cc}\p{Cf}]/iu;

const targetError = (destination: string, occupied = false) =>
  new TemplateTargetError({
    destination,
    message: "The template destination must be a missing or empty directory, without symlinks.",
    remediation: occupied
      ? "Choose a new or empty directory, or run lando create with --add to apply a template to an existing project."
      : "Choose a new writable project directory and retry.",
  });

const sameIdentity = (
  left: TemplateDirectoryIdentity | undefined,
  right: TemplateDirectoryIdentity | undefined,
): boolean =>
  left === undefined ? right === undefined : right !== undefined && sameDestination(left, right);

const admitStrict = Effect.fnUntraced(function* (
  requested: string,
  policy: "strict",
): Effect.fn.Return<DestinationTarget, TemplateTargetError> {
  const fail = () => targetError(requested);
  if (reservedDestination.test(requested)) return yield* fail();
  const root = yield* canonicalMissingAppRoot(requested).pipe(mapFailures(fail));
  if (root !== requested && reservedDestination.test(root)) return yield* fail();
  const observed = yield* Effect.tryPromise({
    try: async () => {
      await inspectInitOutputPath(requested);
      const anchor = await observeInitDestinationAnchor(requested);
      let occupancy: DestinationTarget["occupancy"] = "missing";
      let identity: TemplateDirectoryIdentity | undefined;
      if (anchor.path === requested) {
        const { occupant } = await inspectNewDestination(requested);
        occupancy = occupant === undefined ? "empty" : "occupied";
        const info = await lstat(requested, { bigint: true });
        identity = { dev: info.dev, ino: info.ino, birthtimeNs: info.birthtimeNs };
      }
      if (root === requested) return { anchor, occupancy, identity };
      // An alternate spelling (such as an 8.3 path) may change only the existing prefix.
      const canonicalPath = await realpath(anchor.path);
      const suffix = relative(anchor.path, requested);
      if (resolve(canonicalPath, suffix) !== root) return undefined;
      await inspectInitOutputPath(root);
      const canonical = await observeInitDestinationAnchor(root);
      if (canonical.path !== canonicalPath || canonical.dev !== anchor.dev || canonical.ino !== anchor.ino)
        return undefined;
      return { anchor, occupancy, identity };
    },
    catch: fail,
  });
  if (observed === undefined) return yield* fail();
  return { policy, requested, root, ...observed };
});

const admitCanonical = Effect.fnUntraced(function* (
  requested: string,
  policy: "canonical",
): Effect.fn.Return<DestinationTarget, TemplateTargetError> {
  const fail = () => targetError(requested);
  const original = yield* observeDestination(requested).pipe(mapFailures(fail));
  const root = yield* canonicalMissingAppRoot(requested).pipe(mapFailures(fail));
  const canonical = requested === root ? original : yield* observeDestination(root).pipe(mapFailures(fail));
  if (!sameIdentity(original.identity, canonical.identity)) return yield* fail();
  const occupancy =
    original.status === "occupied" || canonical.status === "occupied"
      ? "occupied"
      : original.status === "empty" || canonical.status === "empty"
        ? "empty"
        : "missing";
  const anchor = yield* Effect.tryPromise({
    try: () => observeInitDestinationAnchor(root),
    catch: fail,
  });
  return { policy, requested, root, occupancy, identity: canonical.identity, anchor };
});

export const admitDestination = Effect.fnUntraced(function* (
  requested: string,
  policy: DestinationTarget["policy"],
): Effect.fn.Return<DestinationTarget, TemplateTargetError> {
  switch (policy) {
    case "strict":
      return yield* admitStrict(requested, policy);
    case "canonical":
      return yield* admitCanonical(requested, policy);
    default:
      return policy satisfies never;
  }
});

export const verifyDestination = Effect.fnUntraced(function* (target: DestinationTarget) {
  const admitted = yield* admitDestination(target.requested, target.policy);
  if (
    admitted.root !== target.root ||
    admitted.occupancy !== target.occupancy ||
    !sameIdentity(admitted.identity, target.identity) ||
    !Bun.deepEquals(admitted.anchor, target.anchor)
  )
    // A create that waited for another one in the same folder finds its project there.
    return yield* targetError(
      target.requested,
      admitted.occupancy === "occupied" && target.occupancy !== "occupied",
    );
});

type DestinationAttempt =
  | { readonly ok: true; readonly target: DestinationTarget }
  | { readonly ok: false; readonly occupied: boolean; readonly error: TemplateTargetError };

/**
 * The folder a check of a template plans against when its author names none: the default one, as if it
 * were missing. What is there says nothing about the template, and can be the template itself.
 */
export const assumeDestination = Effect.fnUntraced(function* (
  cwd: string,
  fallback: string,
  policy: DestinationTarget["policy"],
): Effect.fn.Return<DestinationTarget, TemplateTargetError> {
  const { root: parent, anchor } = yield* admitDestination(resolve(cwd), policy);
  const root = resolve(parent, fallback);
  return {
    policy,
    requested: resolve(cwd, fallback),
    root,
    occupancy: "missing",
    identity: undefined,
    anchor,
  };
});

interface ResolveDestinationOptions {
  readonly fallback: string;
  readonly picking: boolean;
  readonly policy: DestinationTarget["policy"];
}

export const requireMcpDestination = Effect.fnUntraced(function* (
  destination: string | undefined,
  callCwd: string,
  sessionCwd: string | undefined,
) {
  const fail = () =>
    new TemplateTargetError({
      ...(destination === undefined ? {} : { destination }),
      message: "The template destination must be relative and stay inside the MCP session directory.",
      remediation: "Pass a relative destination that resolves inside the session directory.",
    });
  if (
    destination === undefined ||
    destination.trim() === "" ||
    isAbsolute(destination) ||
    sessionCwd === undefined
  )
    return yield* Effect.fail(fail());
  const sessionRoot = yield* canonicalMissingAppRoot(sessionCwd).pipe(mapFailures(fail));
  const callRoot = yield* canonicalMissingAppRoot(callCwd).pipe(mapFailures(fail));
  if (!isPathWithin(sessionRoot, callRoot)) return yield* Effect.fail(fail());
  const canonical = yield* canonicalMissingAppRoot(resolve(callRoot, destination)).pipe(mapFailures(fail));
  if (!isPathWithin(sessionRoot, canonical)) return yield* Effect.fail(fail());
});

export const resolveDestination = Effect.fnUntraced(function* (
  cwd: string,
  supplied: string | undefined,
  { fallback, picking, policy }: ResolveDestinationOptions,
) {
  const attempt = Effect.fnUntraced(function* (input: string): Effect.fn.Return<DestinationAttempt> {
    const requested = resolve(cwd, input);
    const admitted = yield* Effect.result(admitDestination(requested, policy));
    if (admitted._tag === "Failure") return { ok: false, occupied: false, error: admitted.failure };
    const target = admitted.success;
    if (target.occupancy === "occupied")
      return { ok: false, occupied: true, error: targetError(requested, true) };
    return { ok: true, target };
  });

  if (supplied !== undefined || !picking) {
    const result = yield* attempt(supplied ?? fallback);
    if (result.ok) return result.target;
    return yield* Effect.fail(result.error);
  }

  const interaction = yield* InteractionService;
  let message = "Where should Lando create the project? Enter a new or empty folder.";
  while (true) {
    const answer = yield* interaction.prompt({
      name: "destination",
      type: "text",
      message,
      validate: { pattern: "\\S", message: "Enter a destination directory." },
    });
    if (typeof answer !== "string" || !answer.trim())
      return yield* Effect.fail(
        new TemplateTargetError({
          message: "A destination is required.",
          remediation: "Enter a path to a missing or empty directory.",
        }),
      );
    const result = yield* attempt(answer);
    if (result.ok) return result.target;
    message = result.occupied
      ? "That folder is not empty. Enter a new or empty folder."
      : `${result.error.message} Enter a new or empty folder.`;
  }
});

export const resolveAddDestination = Effect.fnUntraced(function* (input: {
  readonly cwd: string;
  readonly supplied: string | undefined;
  /** The folder a run without a destination uses. Defaults to the project root. */
  readonly suggested: string | undefined;
  readonly asking: boolean;
  readonly projectTarget: DestinationTarget;
}) {
  const { cwd, supplied, suggested, asking, projectTarget } = input;
  const projectRoot = projectTarget.root;

  const validate = Effect.fnUntraced(function* (raw: string) {
    const requested = resolve(cwd, raw);
    const admitted = yield* Effect.result(admitDestination(requested, projectTarget.policy));
    if (admitted._tag === "Failure") return { ok: false as const, error: admitted.failure };
    const target = admitted.success;
    if (!isPathWithin(projectRoot, target.root)) {
      return {
        ok: false as const,
        error: new TemplateTargetError({
          destination: target.requested,
          message: "In --add mode, the destination must be inside the project root.",
          remediation: `Choose a destination inside ${projectRoot} or omit it to target the project root.`,
        }),
      };
    }
    const existingDestDir = target.identity !== undefined ? target.root : target.anchor.path;
    const destDiscovery = yield* discoverForOperation(existingDestDir);
    if (destDiscovery.kind === "found" && destDiscovery.directory !== projectRoot) {
      return {
        ok: false as const,
        error: new TemplateTargetError({
          destination: target.requested,
          message: `Destination ${target.requested} belongs to a different Lando app at ${destDiscovery.directory}.`,
          remediation: `Run the command from ${destDiscovery.directory} instead.`,
        }),
      };
    }
    if (
      destDiscovery.kind === "stopped" &&
      destDiscovery.reason === "marker" &&
      destDiscovery.directory !== projectRoot &&
      isPathWithin(projectRoot, destDiscovery.directory)
    ) {
      return {
        ok: false as const,
        error: new TemplateTargetError({
          destination: target.requested,
          message: `Destination ${target.requested} is separated from the project root by a .lando.stop boundary.`,
          remediation:
            "Run the command from inside that directory or choose a destination within this project.",
        }),
      };
    }
    return { ok: true as const, target };
  });

  const folder = supplied ?? (asking ? undefined : suggested);
  if (folder !== undefined) {
    const checked = yield* validate(folder);
    if (checked.ok) return checked.target;
    return yield* Effect.fail(checked.error);
  }
  if (!asking) return projectTarget;

  const interaction = yield* InteractionService;
  let message = "Where in this project should Lando add the files?";
  while (true) {
    const answer = yield* interaction.prompt({
      name: "destination",
      type: "text",
      message,
      default: suggested === undefined ? projectRoot : relative(cwd, suggested),
      validate: { pattern: "\\S", message: "Enter a destination directory." },
    });
    if (typeof answer !== "string" || !answer.trim())
      return yield* Effect.fail(
        new TemplateTargetError({
          message: "A destination is required.",
          remediation: `Enter a path inside ${projectRoot}.`,
        }),
      );
    const checked = yield* validate(answer);
    if (checked.ok) return checked.target;
    message = `${checked.error.message} Enter a folder inside ${projectRoot}.`;
  }
});
