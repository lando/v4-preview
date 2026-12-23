import { join } from "node:path";
import { LandofileValidationError, RemoteError } from "@lando/sdk/errors";
import { Effect, Result, Semaphore } from "effect";
import { type ResolvedAppTarget, reloadAppTarget } from "../landofile/app-resolution.ts";

/** Remote reads and transfers share the same generation, including effects constructed before an edit. */
export const makeRemoteSnapshot = (initial: ResolvedAppTarget) => {
  const serialize = Semaphore.makeUnsafe(1).withPermits(1);
  let current: ResolvedAppTarget | undefined = initial;
  const unavailable = () =>
    new LandofileValidationError({
      file: join(initial.root, ".lando.yml"),
      issues: [],
      message:
        "The remote edit may have been saved, but this handle could not refresh its Landofile and plan.",
      remediation: "Check the Landofile and reopen the app before using remotes again.",
    });

  // A confirmation callback can re-enter this handle. Only snapshot acquisition waits for edits.
  const snapshot = serialize(
    Effect.suspend(() => (current ? Effect.succeed(current) : Effect.fail(unavailable()))),
  );
  const read = <A, E, R>(run: (target: ResolvedAppTarget) => Effect.Effect<A, E, R>) =>
    Effect.flatMap(snapshot, run);

  const select = <A, E, R>(run: (target: ResolvedAppTarget) => Effect.Effect<A, E, R>) =>
    read((target): Effect.Effect<A, E | RemoteError, R> => {
      // Removing the last name must not silently recreate it from an installed source of the same name.
      if (target !== initial && Object.keys(target.landofile?.document.remotes ?? {}).length === 0)
        return Effect.fail(
          new RemoteError({
            message: "This handle has no configured remotes after the edit.",
            remediation: "Add a remote with app.remote.add() or reopen the app to use an installed source.",
          }),
        );
      return run(target);
    });

  const edit = Effect.fnUntraced(function* <A, E, R>(write: Effect.Effect<A, E, R>) {
    if (!current) return yield* unavailable();
    if (initial.source && (initial.source.kind === "inline" || initial.source.name !== ".lando.yml"))
      return yield* new RemoteError({
        message: "Remote edits only change the app's canonical .lando.yml.",
        remediation: "Open the app from its root or .lando.yml before editing remotes.",
      });
    // A cancelled write can have reached disk. Only a rejected edit may reuse the old snapshot.
    const previous = current;
    current = undefined;
    const receipt = yield* write.pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          current = previous;
        }),
      ),
    );
    const refreshed = yield* Effect.result(
      reloadAppTarget(initial, { readOnly: false, capabilities: "available", purpose: "existing" }),
    );
    if (
      Result.isFailure(refreshed) ||
      refreshed.success.plan.id !== initial.plan.id ||
      refreshed.success.root !== initial.root
    )
      return yield* unavailable();
    current = refreshed.success;
    return receipt;
  }, serialize);

  return { read, select, edit };
};
