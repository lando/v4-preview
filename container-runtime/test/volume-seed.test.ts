import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { identityRedactor } from "@lando/sdk/command-result";
import { AppId, ProviderId } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { Effect, Schema, Stream } from "effect";
import { dataHelperImage, makeProviderDataPlane } from "../src/data-plane.ts";
import { seedBarrierFor, withSeedVolumePreparation } from "../src/seed-volume-preparation.ts";
import {
  VOLUME_ARCHIVE_MOUNT,
  volumeArchivePublishScript,
  volumeArchiveReconcileScript,
  volumeArchiveStageCommand,
  volumeStagingDirectory,
} from "../src/volume-archive.ts";
import { FakeEngine } from "./support/fake-engine.ts";
import { seedSnapshot } from "./support/seed-volume-preparation.ts";

const provider = ProviderId.make("lando");
const target = { app: AppId.make("worktree"), store: "worktree-data" };
const plan = makeExecutableAppPlanFixture({
  id: target.app,
  provider,
  services: {},
  stores: [{ kind: "data", name: target.store, scope: "app" }],
});
const command = Schema.decodeUnknownSync(Schema.Struct({ Cmd: Schema.Array(Schema.String) }));

// Use disposable mounts and test ordering without flushing the host's filesystems.
const runHelper = (cwd: string, script: string, stdin?: Uint8Array, failSync = false) => {
  const local = script.replaceAll(VOLUME_ARCHIVE_MOUNT, ".").replaceAll("/snapshot", "../snapshot");
  const sync = failSync ? "return 1" : ":";
  const { exitCode, signalCode, stderr } = Bun.spawnSync(["bash", "-c", `sync() { ${sync}; }\n${local}`], {
    cwd,
    stdin: stdin ?? "ignore",
  });
  if (exitCode === null) throw new Error(`Volume helper terminated by ${signalCode}`);
  return { exitCode, stderr };
};

const withRoot = async (run: (root: string) => void | Promise<void>) => {
  const root = mkdtempSync(join(tmpdir(), "lando-volume-seed-"));
  try {
    await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const fixture = (root: string) => {
  const cwd = join(root, "volume");
  const source = join(root, "snapshot");
  mkdirSync(cwd);
  mkdirSync(source);
  writeFileSync(join(source, "payload"), "checkpoint");
  const archive = Bun.spawnSync(["tar", "-cf", "-", "."], { cwd: source });
  expect(archive.exitCode).toBe(0);
  const engine = new FakeEngine();
  const snapshot = seedSnapshot(engine, provider);
  engine.assets.volumes.set(target.store, {
    Name: target.store,
    Labels: { "dev.lando.volume-instance": "gen-1" },
  });
  engine.observers.set("container.create", ({ body }) => {
    const script = command(body).Cmd[2];
    if (!script) throw new Error("Missing volume helper");
    engine.containers.behavior = runHelper(cwd, script, archive.stdout);
  });
  const plane = makeProviderDataPlane({
    providerId: provider,
    api: engine.api,
    capabilities: { volumeSnapshot: "native", volumeArchive: true },
    redactor: identityRedactor,
    pullHelperImage: (ref) => Effect.succeed({ ref, digest: dataHelperImage.digest }),
  });
  const transports = {
    archive: (beforeCommit: Effect.Effect<void>) =>
      plane.importVolume({ target, archive: Stream.make(archive.stdout), beforeCommit }),
    native: (beforeCommit: Effect.Effect<void>) =>
      plane.restoreVolume({ target, expectedTargetGeneration: "gen-1", snapshot }, { beforeCommit }),
  };
  const run = (transport: keyof typeof transports, beforeCommit: () => void) =>
    Effect.runPromise(
      Effect.gen(function* () {
        // The worktree coordinator captures its services before entering the provider's barrier.
        const services = yield* Effect.context<never>();
        const seed = () =>
          Effect.scoped(transports[transport](Effect.sync(beforeCommit))).pipe(Effect.provide(services));
        const apply = Effect.gen(function* () {
          const barrier = yield* seedBarrierFor(plan, provider);
          if (barrier === undefined) throw new Error("Missing pre-start seed barrier");
          yield* barrier.seed([]);
        });
        return yield* withSeedVolumePreparation(
          { plan, wholeVolumes: new Set([target.store]), seed },
          apply,
        ).pipe(Effect.result);
      }),
    );
  return { cwd, run, engine };
};

for (const transport of ["archive", "native"] as const) {
  test.each([
    ["empty", "none"],
    ["payload", "before"],
    [".hidden", "before"],
    ["dangling", "before"],
    [".lando-volume-witness.json", "before"],
    [".lando-import-foreign", "before"],
    [".lando-replaced-foreign", "before"],
    ["payload", "late"],
    [".hidden", "late"],
    ["..hidden", "late"],
    ["dangling", "late"],
    [".lando-import-foreign", "late"],
    [".lando-installing-foreign", "late"],
  ] as const)(`${transport} worktree seed: %s (%s)`, (name, timing) =>
    withRoot(async (root) => {
      const f = fixture(root);
      const path = join(f.cwd, name);
      const directory = name === ".lando-import-foreign" || name === ".lando-replaced-foreign";
      const occupy = () => {
        if (name === "dangling") symlinkSync("missing", path);
        else if (directory) {
          mkdirSync(path);
          writeFileSync(join(path, "prior"), "original");
        } else writeFileSync(path, "original");
      };
      if (timing === "before") occupy();
      let staged = false;
      const result = await f.run(transport, () => {
        staged = true;
        if (timing === "late") occupy();
      });
      expect(staged).toBe(timing !== "before");
      if (timing === "none") {
        expect(result._tag).toBe("Success");
        expect(readdirSync(f.cwd)).toEqual(["payload"]);
        expect(readFileSync(join(f.cwd, "payload"), "utf8")).toBe("checkpoint");
      } else {
        expect(readdirSync(f.cwd)).toEqual([name]);
        if (name === "dangling") expect(readlinkSync(path)).toBe("missing");
        else expect(readFileSync(directory ? join(path, "prior") : path, "utf8")).toBe("original");
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "VolumeOperationError", store: target.store, details: { phase: "extract" } },
        });
      }
    }),
  );

  test(`${transport} seed refuses an empty volume if it cannot rule out a writer`, () =>
    withRoot(async (root) => {
      const f = fixture(root);
      f.engine.inject("container.list", Effect.succeed({ status: 500, body: "" }));
      const result = await f.run(transport, () => {
        throw new Error("Unexpected commit attempt");
      });
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
      expect(readdirSync(f.cwd)).toEqual([]);
    }));
}

test.each(["directory", "symlink"])("seed never publishes or discards a substitute staging %s", (kind) =>
  withRoot(async (root) => {
    const f = fixture(root);
    const original = join(root, "original");
    const result = await f.run("archive", () => {
      const [name] = readdirSync(f.cwd);
      if (!name) throw new Error("Missing staging directory");
      const stage = join(f.cwd, name);
      renameSync(stage, original);
      if (kind === "symlink") symlinkSync(original, stage);
      else mkdirSync(stage);
      writeFileSync(join(stage, "foreign"), "untouched");
    });
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
    const entries = readdirSync(f.cwd);
    expect(entries).toHaveLength(1);
    const stage = join(f.cwd, entries[0] ?? "");
    if (kind === "symlink") expect(readlinkSync(stage)).toBe(original);
    expect(readFileSync(join(stage, "foreign"), "utf8")).toBe("untouched");
    expect(readFileSync(join(original, "payload"), "utf8")).toBe("checkpoint");
  }),
);

test("interrupted seed recovery never moves a writer's colliding entry aside", () =>
  withRoot((root) => {
    const id = crypto.randomUUID();
    const command = volumeArchiveStageCommand(id, { seed: true });
    expect(runHelper(root, command[2] ?? "").exitCode).toBe(0);
    const source = join(root, volumeStagingDirectory(id), "payload");
    writeFileSync(source, "checkpoint");
    expect(runHelper(root, volumeArchivePublishScript(id, true), undefined, true).exitCode).not.toBe(0);
    const path = join(root, "payload");
    writeFileSync(path, "original");
    expect(runHelper(root, volumeArchiveReconcileScript()).exitCode).not.toBe(0);
    expect(readFileSync(path, "utf8")).toBe("original");
    expect(readFileSync(source, "utf8")).toBe("checkpoint");
    renameSync(path, join(root, "preserved"));
    expect(runHelper(root, volumeArchiveReconcileScript()).exitCode).toBe(0);
    expect(readFileSync(path, "utf8")).toBe("checkpoint");
    expect(readFileSync(join(root, "preserved"), "utf8")).toBe("original");
  }));
