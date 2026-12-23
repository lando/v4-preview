import { expect } from "bun:test";
import { mkdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { publishPrivateCopy } from "@lando/container-runtime/private-copy-store";
import type { ScenarioContext } from "@lando/core/testing";
import { makeLandoPaths } from "@lando/paths";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const GcReport = Schema.Struct({
  ok: Schema.Boolean,
  result: Schema.Struct({
    candidates: Schema.Array(
      Schema.Struct({
        root: Schema.String,
        appliedState: Schema.Boolean,
        dataIdentity: Schema.Boolean,
        services: Schema.Array(Schema.String),
        dataVolumes: Schema.Array(Schema.String),
        ownershipMembers: Schema.Array(Schema.String),
        workerState: Schema.Boolean,
      }),
    ),
    roots: Schema.Array(Schema.Struct({ root: Schema.String, outcome: Schema.String })),
    scans: Schema.Array(Schema.Struct({ providerId: Schema.String, runtimeObserved: Schema.Boolean })),
    unreadableRecords: Schema.Array(Schema.Struct({ path: Schema.String, kind: Schema.String })),
    privateCopies: Schema.optionalKey(
      Schema.Struct({ status: Schema.String, copies: Schema.Number, referenced: Schema.Number }),
    ),
    privateCopyOutcome: Schema.optionalKey(
      Schema.Struct({ removed: Schema.Number, kept: Schema.Number, failed: Schema.Number }),
    ),
    orphanedDataRoots: Schema.Array(
      Schema.Struct({
        dataRoot: Schema.String,
        approval: Schema.String,
        containers: Schema.Array(Schema.Unknown),
      }),
    ),
    orphans: Schema.Array(
      Schema.Struct({
        dataRoot: Schema.String,
        approval: Schema.String,
        outcome: Schema.String,
      }),
    ),
    runtimeStorage: Schema.Array(
      Schema.Struct({
        provider: Schema.String,
        items: Schema.Array(Schema.Struct({ kind: Schema.String, id: Schema.String })),
      }),
    ),
    runtimeStorageScans: Schema.Array(
      Schema.Struct({
        provider: Schema.String,
        status: Schema.String,
        reason: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
});
const decodeReport = Schema.decodeUnknownSync(Schema.fromJsonString(GcReport));

const runChecked = Effect.fnUntraced(function* (
  context: ScenarioContext,
  command: string | readonly string[],
  options?: Parameters<ScenarioContext["runCli"]>[1],
) {
  const run = yield* context.runCli(command, options);
  expect(run.exitCode, `${run.command.join(" ")}\n${run.stderr}${run.stdout.slice(0, 2400)}`).toBe(0);
  return run.stdout;
});

const appWithConfig = (context: ScenarioContext, kind: "scenario" | "e2e") =>
  Effect.promise(async () => {
    const app = join(context.testDir, "gc-app");
    await mkdir(app);
    await writeFile(join(app, "config.txt"), "kept by gc-app\n");
    const services =
      kind === "scenario"
        ? "    image: busybox:1.37\n    command: sleep infinity"
        : `    type: redis
    storage:
      - store: packages
        target: /packages
        kind: cache
        key: node-packages`;
    await writeFile(
      join(app, ".lando.yml"),
      `name: gc-file-mode
services:
  app:
${services}
    configs:
      - source: config
        target: /etc/lando-gc.txt
        mode: "0444"
configs:
  config:
    file: ./config.txt
`,
    );
    return realpath(app);
  });

export const cases: readonly GuideCase[] = [
  {
    id: "gc-private-copies",
    reason: "The sweep reports and removes an old unused copy without offering a copy still in use",
    tags: ["cli", "lifecycle"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* appWithConfig(context, "scenario");
        const data = join(context.testDir, "host", "data");
        const { source: used, digest: usedDigest } = yield* Effect.promise(() =>
          publishPrivateCopy(data, { contents: new TextEncoder().encode("kept by gc-app\n"), mode: 0o444 }),
        );
        const { source: unused, digest: unusedDigest } = yield* Effect.promise(() =>
          publishPrivateCopy(data, { contents: new TextEncoder().encode("unused"), mode: 0o444 }),
        );
        yield* runChecked(context, "lando version", { enter: "gc-app" });
        yield* runChecked(context, "lando start --format=json");
        const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
        yield* Effect.promise(() =>
          Promise.all([used, unused].map((path) => utimes(dirname(path), old, old))),
        );
        const listed = yield* runChecked(context, "lando apps:gc --format=json");
        expect(listed).not.toContain(usedDigest);
        expect(listed).not.toContain(unusedDigest);
        expect(decodeReport(listed).result.privateCopies, listed).toMatchObject({
          status: "scanned",
          copies: 1,
          referenced: 1,
        });
        const pruned = yield* runChecked(context, "lando apps:gc --prune --yes --format=json");
        expect(pruned).not.toContain(unusedDigest);
        expect(decodeReport(pruned).result.privateCopyOutcome).toEqual({ removed: 1, kept: 0, failed: 0 });
        expect(yield* Effect.promise(() => Bun.file(unused).exists())).toBe(false);
        expect(yield* Effect.promise(() => Bun.file(used).exists())).toBe(true);
      }),
  },
  {
    id: "gc-data-identity-only",
    reason: "A deleted folder with only data identity left is found and pruned only with volumes enabled",
    tags: ["cli", "lifecycle"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const root = yield* appWithConfig(context, "scenario");
        yield* runChecked(context, "lando version", { enter: "gc-app" });
        yield* runChecked(context, "lando start --format=json");
        yield* runChecked(context, "lando destroy --keep-data --yes --format=json", { enter: ".." });
        yield* Effect.promise(() => rm(root, { recursive: true }));
        const listed = decodeReport(yield* runChecked(context, "lando apps:gc --format=json"));
        expect(listed.result.candidates).toEqual([
          {
            root,
            appliedState: false,
            dataIdentity: true,
            services: [],
            dataVolumes: [],
            ownershipMembers: [],
            workerState: false,
          },
        ]);
        yield* runChecked(context, "lando apps:gc --prune --yes --format=json");
        expect(
          decodeReport(yield* runChecked(context, "lando apps:gc --format=json")).result.candidates,
        ).toEqual(listed.result.candidates);
        const pruned = decodeReport(
          yield* runChecked(context, "lando apps:gc --prune --volumes --yes --format=json"),
        );
        expect(pruned.result.roots).toEqual([{ root, outcome: "destroyed" }]);
        expect(
          decodeReport(yield* runChecked(context, "lando apps:gc --format=json")).result.candidates,
        ).toEqual([]);
      }),
  },
  {
    id: "gc-unreadable-worker",
    reason: "An unreadable worker record is reported and kept without failing a general prune",
    tags: ["cli", "lifecycle"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const paths = makeLandoPaths({ userDataRoot: join(context.testDir, "host", "data") });
        const directory = paths.hostProxyRunDir("gc-unreadable", join(context.testDir, "absent"));
        const record = join(directory, "worker.json");
        yield* Effect.promise(async () => {
          await mkdir(directory, { recursive: true, mode: 0o700 });
          await writeFile(record, "{", { mode: 0o600 });
        });
        const pruned = decodeReport(yield* runChecked(context, "lando apps:gc --prune --yes --format=json"));
        expect(pruned.result.unreadableRecords).toEqual([{ path: record, kind: "worker-state" }]);
        expect(pruned.result.roots).toEqual([]);
        expect(yield* Effect.promise(() => Bun.file(record).text())).toBe("{");
      }),
  },
  {
    id: "gc-missing-root-with-private-mount",
    reason: "One general prune clears a missing app with file-mode config and data on a live engine",
    tags: ["cli", "lifecycle"],
    layer: "e2e",
    timeout: 180_000,
    run: (context) =>
      Effect.gen(function* () {
        const root = yield* appWithConfig(context, "e2e");
        const env = {
          LANDO_PROVIDER: "podman",
          LANDO_USER_DATA_ROOT: join(context.testDir, "gc-data"),
          LANDO_USER_CACHE_ROOT: join(context.testDir, "gc-cache"),
          LANDO_USER_CONF_ROOT: join(context.testDir, "gc-config"),
          LANDO_SYSTEM_PLUGIN_ROOT: join(context.testDir, "gc-system-plugins"),
          // CI exports this one, and it wins over DOCKER_HOST.
          LANDO_TEST_DOCKER_SOCKET: join(context.testDir, "unused-docker.sock"),
        };
        const run = (command: string | readonly string[], enter?: string) =>
          runChecked(context, command, { env, ...(enter === undefined ? {} : { enter }) });
        const checkpoint = yield* context.deferCleanup(
          // Retire this installation's shared bridge, which is not owned by the app GC just removed.
          [run("lando uninstall --purge --yes --format=json")],
          true,
        );
        checkpoint();
        // Keep unrelated global containers out of this disposable installation.
        yield* run("lando global:disable --all --format=json");
        yield* run("lando version", basename(root));
        yield* run("lando start --format=json", "..");
        yield* Effect.promise(() => rm(root, { recursive: true }));
        const before = decodeReport(yield* run("lando apps:gc --format=json"));
        expect(before.result.scans).toContainEqual({ providerId: "podman", runtimeObserved: true });
        expect(
          before.result.scans
            .filter(({ providerId }) => providerId !== "podman")
            .every(({ runtimeObserved }) => runtimeObserved === false),
        ).toBe(true);
        const candidate = before.result.candidates.find((entry) => entry.root === root);
        expect(candidate).toMatchObject({ dataIdentity: true, services: ["gc-file-mode/app"] });
        expect(candidate?.dataVolumes).not.toEqual([]);
        const pruned = decodeReport(yield* run("lando apps:gc --prune --volumes --yes --format=json"));
        expect(pruned.result.roots).toEqual([{ root, outcome: "destroyed" }]);
        expect(decodeReport(yield* run("lando apps:gc --format=json")).result.candidates).toEqual([]);
      }),
  },
  {
    id: "reclaim-orphaned-data-root",
    reason:
      "Leftovers of a deleted data root are listed and removed by token on a shared local engine without touching another data root",
    tags: ["cli", "lifecycle"],
    layer: "e2e",
    timeout: 180_000,
    run: (context) =>
      Effect.gen(function* () {
        const gcRoot = join(context.testDir, "gc-root");
        const sharedEngineEnv = { LANDO_PROVIDER: "podman" } as const;
        const gc = (command: string) =>
          Effect.gen(function* () {
            const run = yield* context.runCli(command, {
              env: { ...sharedEngineEnv, LANDO_USER_DATA_ROOT: gcRoot },
            });
            expect(run.exitCode, run.stderr).toBe(0);
            return decodeReport(run.stdout.trimEnd());
          });

        const rootA = join(context.testDir, "root-a");
        yield* Effect.promise(async () => {
          await mkdir(rootA, { recursive: true });
          await mkdir(gcRoot, { recursive: true });
        });
        yield* context.fixtures.use("orphan-leftovers");
        // Both data roots share the local engine through the podman provider; each managed data root has its own runtime.
        const started = yield* context.runCli("lando start --format=json", {
          env: { ...sharedEngineEnv, LANDO_USER_DATA_ROOT: rootA },
        });
        expect(started.exitCode, started.stderr).toBe(0);
        yield* Effect.promise(() => rm(rootA, { recursive: true, force: true }));
        yield* context.deferCleanup(
          [
            Effect.gen(function* () {
              const current = yield* gc("lando apps:gc --format=json");
              const row = current.result.orphanedDataRoots.find((entry) => entry.dataRoot === rootA);
              if (row === undefined) return;
              const pruned = yield* gc(`lando apps:gc --prune --approve ${row.approval} --format=json`);
              expect(pruned.result.orphans.find((entry) => entry.approval === row.approval)?.outcome).toBe(
                "reclaimed",
              );
            }),
          ],
          true,
        );

        const listed = yield* gc("lando apps:gc --format=json");
        const row = listed.result.orphanedDataRoots.find((entry) => entry.dataRoot === rootA);
        if (row === undefined) throw new Error(`Expected an orphaned data root row for ${rootA}`);
        expect(row.containers.length).toBeGreaterThan(0);
        expect(listed.result.runtimeStorage).toEqual([]);
        expect(listed.result.runtimeStorageScans).toContainEqual({
          provider: "podman",
          status: "skipped",
          reason: "unsupported",
        });
        const approval = row.approval;

        const unapproved = yield* gc("lando apps:gc --prune --yes --format=json");
        expect(unapproved.result.orphanedDataRoots.some((entry) => entry.dataRoot === rootA)).toBe(true);
        expect(unapproved.result.orphans.some((entry) => entry.dataRoot === rootA)).toBe(false);

        const approved = yield* gc(`lando apps:gc --prune --approve ${approval} --format=json`);
        expect(approved.result.orphans.find((entry) => entry.dataRoot === rootA)?.outcome).toBe("reclaimed");
        const after = yield* gc("lando apps:gc --format=json");
        expect(after.result.orphanedDataRoots.some((entry) => entry.dataRoot === rootA)).toBe(false);
      }),
  },
];
