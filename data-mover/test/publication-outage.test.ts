import { expect, test } from "bun:test";
import { classifyVolumeArchiveCommand } from "@lando/container-runtime/volume-archive";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { DataTransferError, ProviderUnavailableError, VolumeOperationError } from "@lando/sdk/errors";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect, Exit } from "effect";
import { run, runScoped, store, withCatalog } from "./catalog-fixture.ts";
import { archive, client, generation, interrupted, source, target } from "./publication-fixture.ts";

test.each(["publish", "dispose"])(
  "a source-bound copy needs its importer through disposal: outage after %s",
  (phase) =>
    withCatalog(async (f) => {
      const { provider, engine, read, record } = await interrupted(f);
      const exporter = client(f);
      exporter.engine.containers.behavior = { stdout: archive };
      const { coordinationKey } = await run(provider.locateVolume(target));
      const down = new ProviderUnavailableError({
        providerId: "lando",
        operation: "info",
        message: "Runtime disconnected",
        remediation: "Run `lando doctor`.",
      });
      let afterCleanup: number | undefined;
      engine.observers.set("container.delete", () => {
        const cmd = engine.containers.history.at(-1)?.config.Cmd ?? [];
        if (classifyVolumeArchiveCommand(cmd).kind !== phase) return;
        afterCleanup = engine.requests.length;
        engine.fail("storage.identity", down);
      });
      const mover = f.mover({ ...provider, exportVolume: exporter.plane.exportVolume });
      const result = await runScoped(
        mover.transfer({ from: source, to: target, overwrite: true }).pipe(Effect.result),
      );
      const pending = await run(readVolumePublication(f.stateStore, coordinationKey));
      const helpers = engine.containers.history.map(
        ({ config }) => classifyVolumeArchiveCommand(config.Cmd ?? []).kind,
      );
      expect(afterCleanup).toBeDefined();
      expect(await read()).toEqual(record);
      if (phase === "publish") {
        expect(helpers).toEqual(["extract", "publish"]);
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { cause: { details: { phase: "dispose" } } },
        });
        expect(pending).toMatchObject({ operation: "import" });
        expect(pending?.engine).toBeUndefined();
      } else {
        expect(helpers).toEqual(["extract", "publish", "dispose"]);
        expect(result._tag).toBe("Success");
        expect(pending).toBeNull();
        expect(
          engine.requests.slice(afterCleanup).filter(({ operation }) => operation === "storage.identity"),
        ).toEqual([]);
      }
    }),
);

test.each([
  "initial observation",
  "locator recheck",
  "importer selection",
  "importer recheck",
  "nested loader",
  "after begin",
  "publish",
  "dispose",
  "provider return",
] as const)("a bound upgrade preserves the runtime outage at %s", (when) =>
  withCatalog(async (f) => {
    const { provider, engine, connection, read, record } = await interrupted(f);
    const importer = client(f);
    const loader = client(f);
    const initial = when === "initial observation" || when === "locator recheck";
    const down = new ProviderUnavailableError({
      providerId: "lando",
      operation: "info",
      message: "Connection reset",
      details: { code: "ECONNRESET" },
      remediation: initial
        ? "Run `lando doctor` to check the runtime socket."
        : "Run `lando setup` to restart the Lando runtime, then try again.",
    });
    if (when === "initial observation") engine.fail("storage.identity", down);
    if (when === "locator recheck") {
      engine.observers.set("volume.inspect", () => {
        if (connection.probes > 0) engine.fail("storage.identity", down);
      });
    }
    if (when === "nested loader") loader.engine.fail("storage.identity", down);
    if (when === "publish" || when === "dispose") {
      importer.engine.observers.set("container.wait", () => {
        const cmd = importer.engine.containers.history.at(-1)?.config.Cmd ?? [];
        if (classifyVolumeArchiveCommand(cmd).kind === when) importer.engine.fail("storage.identity", down);
      });
    }
    const outage = Effect.sync(() => {
      importer.engine.fail("storage.identity", down);
    });
    const mover = f.mover({
      ...provider,
      importVolume:
        when === "importer selection"
          ? () => Effect.fail(down)
          : (spec) =>
              importer.plane
                .importVolume(spec)
                .pipe(Effect.tap(() => (when === "provider return" ? outage : Effect.void))),
    });
    const result = await Effect.runPromiseExit(
      Effect.scoped(
        mover.upgradeVolume(store, loader.load, {
          expectedGeneration: generation,
          beforeCommit: when === "importer recheck" ? outage : Effect.void,
          onCommitting: when === "after begin" ? outage : Effect.void,
        }),
      ),
    );
    const pending = await read();
    if (when === "after begin" || when === "publish" || when === "dispose" || when === "provider return")
      expect(pending).toMatchObject({ operation: "upgrade", engine: record?.engine });
    else expect(pending).toEqual(record);
    const steps = importer.engine.containers.history.map(
      ({ config }) => classifyVolumeArchiveCommand(config.Cmd ?? []).kind,
    );
    if (initial || when === "importer selection") expect(steps).toEqual([]);
    else if (when === "publish" || when === "dispose") expect(steps).toContain(when);
    else if (when === "provider return") expect(steps).toEqual(["stage", "publish", "dispose"]);
    else expect(steps).not.toContain("publish");
    if (when === "nested loader") expect(loader.engine.containers.history).toHaveLength(0);
    if (!Exit.isFailure(result)) throw new Error("The upgrade succeeded without a verified engine");
    const failure = failureOutcomeFromCause(result.cause).error;
    if (!(failure instanceof DataTransferError || failure instanceof VolumeOperationError)) throw failure;
    if (initial || when === "importer recheck") {
      expect(failure).toBeInstanceOf(DataTransferError);
      expect(failure.cause).toBeInstanceOf(ProviderUnavailableError);
    }
    if (when === "publish" || when === "dispose") {
      expect(failure.cause).toMatchObject({ details: { phase: when } });
    }
    let cause: unknown = failure;
    while (cause instanceof Error && !(cause instanceof ProviderUnavailableError)) cause = cause.cause;
    expect(cause).toBeInstanceOf(ProviderUnavailableError);
    expect(cause).toMatchObject({ operation: "info", details: { code: "ECONNRESET" } });
    expect(failure.remediation).toContain(initial ? "lando doctor" : "lando setup");
    expect(failure.remediation).not.toMatch(/graphRoot|retry|try again/iu);
  }),
);

test("a failed caller check keeps its own error even if the importer goes down during discard", () =>
  withCatalog(async (f) => {
    const { provider, engine, read, record } = await interrupted(f);
    const outage = new ProviderUnavailableError({
      providerId: "lando",
      operation: "info",
      message: "Connection reset",
      remediation: "Run `lando doctor`.",
    });
    const result = await Effect.runPromiseExit(
      Effect.scoped(
        f.mover(provider).upgradeVolume(store, () => Effect.void, {
          expectedGeneration: generation,
          beforeCommit: Effect.suspend(() => {
            engine.fail("storage.identity", outage);
            return Effect.fail("caller-refused" as const);
          }),
        }),
      ),
    );
    if (!Exit.isFailure(result)) throw new Error("The caller refused publication");
    expect(failureOutcomeFromCause(result.cause).error).toBe("caller-refused");
    expect(await read()).toEqual(record);
  }));
