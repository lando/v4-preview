import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type DataStorePlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type VolumeLocator,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import type { RuntimeProviderShape, ServiceRuntimeInfo } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makeTestStateStore, recordInterruptedPublication } from "@lando/state-store/testing";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect } from "effect";
import { dataHelperImage } from "../src/helper-images.ts";
import { finishInterruptedPublication } from "../src/interrupted-publication.ts";

const service = ServiceName.make("db");
const store: DataStorePlan = { name: "db-data", scope: "service", kind: "data" };
const plan = makeAppPlanFixture({
  services: {
    [service]: makeServicePlanFixture({
      name: service,
      mounts: [
        { type: "volume", store: store.name, target: PortablePath.make("/var/lib/mysql"), readOnly: false },
      ],
    }),
  },
  stores: [store],
  primaryService: service,
});
const ownerRoot = planAppIdentity(plan).appRoot;
const key = "coord:db-data";
const ref = { app: planDataId(plan), store: store.name, scope: store.scope };
const tx = "11111111-1111-4111-8111-111111111111";
const down = new ProviderUnavailableError({
  providerId: "test",
  operation: "test",
  message: "engine is down",
  remediation: "Start it.",
});

let volume = "";
beforeEach(async () => {
  volume = await mkdtemp(join(tmpdir(), "lando-finish-"));
});
afterEach(() => rm(volume, { recursive: true, force: true }));

const located = (generation?: string): VolumeLocator => ({
  coordinationKey: key,
  nativeName: store.name,
  presence: "present",
  ...(generation === undefined
    ? {}
    : {
        identity: {
          coordinationKey: key,
          nativeName: store.name,
          generation,
          ownerRoot,
          origin: "created" as const,
        },
      }),
});

const halfSwapped = async () => {
  await mkdir(join(volume, `.lando-import-${tx}`));
  await writeFile(join(volume, `.lando-import-${tx}`, "b"), "new");
  await mkdir(join(volume, `.lando-replaced-${tx}`));
  await writeFile(join(volume, `.lando-replaced-${tx}`, "old"), "old");
  await writeFile(join(volume, `.lando-installing-${tx}`), "");
  await writeFile(join(volume, "a"), "new");
};

const setup = async (options: {
  readonly provider?: Partial<RuntimeProviderShape>;
  readonly record?: boolean;
  readonly force?: boolean;
  readonly status?: ServiceRuntimeInfo["status"];
  readonly lock?: "exclusive" | "shared";
}) => {
  const state = makeTestStateStore().service;
  const calls: string[] = [];
  const counted =
    <A extends unknown[], R>(name: string, call: (...args: A) => R) =>
    (...args: A): R => {
      calls.push(name);
      return call(...args);
    };
  const base: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
    locateVolume: () => Effect.succeed(located("gen-1")),
    volumeHolders: () => Effect.succeed([]),
    pullArtifact: ({ ref: image }) =>
      Effect.succeed({ providerId: ProviderId.make("test"), ref: image, digest: dataHelperImage.digest }),
    inspect: (selector) =>
      Effect.succeed({
        app: selector.app,
        appRoot: ownerRoot,
        service: selector.service,
        providerId: plan.provider,
        status: options.status ?? "exited",
        containerId: "own-container",
        publications: { status: "missing" },
        mounts: { status: "missing" },
      } as ServiceRuntimeInfo),
    run: (spec) =>
      Effect.promise(async () => {
        const script = (spec.command[2] ?? "").replaceAll("/lando-data", volume);
        const child = Bun.spawn(["bash", "-c", `sync() { :; }\n${script}`], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        return { exitCode: await child.exited, stdout, stderr };
      }),
    ...options.provider,
  };
  const provider: RuntimeProviderShape = {
    ...base,
    locateVolume: counted("locate", base.locateVolume),
    volumeHolders: counted("holders", base.volumeHolders),
    pullArtifact: counted("pull", base.pullArtifact),
    inspect: counted("inspect", base.inspect),
    run: counted("run", base.run),
  };
  const locked = <A, E>(body: Effect.Effect<A, E>, mode: "exclusive" | "shared" = "exclusive") =>
    withPhysicalVolumeLock(state, { key, name: store.name, mode }, body);
  if (options.record !== false)
    await Effect.runPromise(
      recordInterruptedPublication(state, {
        key,
        nativeName: store.name,
        generation: "gen-1",
        transactionId: tx,
      }),
    );
  const result = await Effect.runPromise(
    locked(
      finishInterruptedPublication({
        stateStore: state,
        provider,
        plan,
        ref,
        coordinationKey: key,
        ...(options.force === undefined ? {} : { force: options.force }),
      }),
      options.lock,
    ),
  );
  const recorded = (await Effect.runPromise(readVolumePublication(state, key))) !== null;
  return { result, calls, recorded };
};

test("no record costs no engine call", async () => {
  await halfSwapped();
  expect(await setup({ record: false })).toEqual({ result: { kind: "none" }, calls: [], recorded: false });
});

test("a recorded half swap is finished and its record cleared", async () => {
  await halfSwapped();
  const { result, calls, recorded } = await setup({});
  expect(result).toEqual({ kind: "reconciled", operation: "restore-archive", outcome: "finished-swap" });
  expect((await readdir(volume)).sort()).toEqual(["a", "b"]);
  // Nothing slow sits between the last holder check and the helper.
  expect(calls).toEqual(["locate", "pull", "holders", "run"]);
  expect(recorded).toBe(false);
});

test("unused staging is discarded and the old data kept", async () => {
  await writeFile(join(volume, "old"), "old");
  await mkdir(join(volume, `.lando-import-${tx}`));
  const { result, recorded } = await setup({});
  expect(result).toEqual({ kind: "reconciled", operation: "restore-archive", outcome: "discarded-staging" });
  expect(await readdir(volume)).toEqual(["old"]);
  expect(recorded).toBe(false);
});

test("a complete volume reports nothing to do and clears the record", async () => {
  const { result, recorded } = await setup({});
  expect(result).toEqual({ kind: "reconciled", operation: "restore-archive", outcome: "nothing-to-do" });
  expect(recorded).toBe(false);
});

test("force finishes a swap seen on the volume without a record", async () => {
  await halfSwapped();
  const { result } = await setup({ record: false, force: true });
  expect(result).toEqual({ kind: "reconciled", outcome: "finished-swap" });
});

test("a proven absent volume retires the record without a helper", async () => {
  const { result, calls, recorded } = await setup({
    provider: {
      locateVolume: () =>
        Effect.succeed({ coordinationKey: key, nativeName: store.name, presence: "absent" }),
    },
  });
  expect(result).toEqual({ kind: "retired", because: "volume-absent" });
  expect(calls).toEqual(["locate"]);
  expect(recorded).toBe(false);
});

test("another generation retires the record, but a marker seen on it is still finished", async () => {
  const provider = { locateVolume: () => Effect.succeed(located("gen-2")) };
  expect(await setup({ provider })).toMatchObject({
    result: { kind: "retired", because: "generation-changed" },
    calls: ["locate"],
    recorded: false,
  });
  await halfSwapped();
  expect(await setup({ provider, force: true })).toMatchObject({
    result: { kind: "reconciled", operation: "restore-archive", outcome: "finished-swap" },
    recorded: false,
  });
});

test("a volume whose generation cannot be read is reconciled, not assumed replaced", async () => {
  await halfSwapped();
  const { result } = await setup({ provider: { locateVolume: () => Effect.succeed(located()) } });
  expect(result).toEqual({ kind: "reconciled", operation: "restore-archive", outcome: "finished-swap" });
});

test.each([
  ["fails", () => Effect.fail(down)],
  ["does not establish presence", () => Effect.succeed({ coordinationKey: key, nativeName: store.name })],
] as const)("an observation that %s is not absence: the record stays", async (_label, locateVolume) => {
  const { result, calls, recorded } = await setup({ provider: { locateVolume } });
  expect(result).toMatchObject({ kind: "refused", reason: "observation-failed", step: "volume" });
  expect(calls).toEqual(["locate"]);
  expect(recorded).toBe(true);
});

test("a foreign holder refuses by name and changes nothing", async () => {
  await halfSwapped();
  const holder = { id: "other", name: "adminer" };
  const { result, calls, recorded } = await setup({
    provider: { volumeHolders: () => Effect.succeed([holder]) },
  });
  expect(result).toEqual({ kind: "refused", reason: "held", holders: [holder] });
  expect(calls).not.toContain("run");
  expect(recorded).toBe(true);
});

const own = { id: "own-container", name: "db" };
test("the app's own stopped container does not block recovery", async () => {
  await halfSwapped();
  const { result } = await setup({ provider: { volumeHolders: () => Effect.succeed([own]) } });
  expect(result).toEqual({ kind: "reconciled", operation: "restore-archive", outcome: "finished-swap" });
});

test.each(["running", "paused", "restarting", "unknown"] as const)(
  "the app's own %s container still refuses",
  async (status) => {
    const { result, recorded } = await setup({
      status,
      provider: { volumeHolders: () => Effect.succeed([own]) },
    });
    expect(result).toEqual({ kind: "refused", reason: "held", holders: [{ ...own, service }] });
    expect(recorded).toBe(true);
  },
);

test("helper image, helper launch, nonzero exit, and missing verdict each refuse and keep the record", async () => {
  expect(await setup({ provider: { pullArtifact: () => Effect.fail(down) } })).toMatchObject({
    result: { kind: "refused", reason: "helper-unavailable", cause: down },
    recorded: true,
  });
  expect(await setup({ provider: { run: () => Effect.fail(down) } })).toMatchObject({
    result: { kind: "refused", reason: "helper-failed", cause: down },
    recorded: true,
  });
  expect(
    await setup({
      provider: { run: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "No space left on device" }) },
    }),
  ).toMatchObject({
    result: { kind: "refused", reason: "helper-failed", exitCode: 1, stderrTail: "No space left on device" },
    recorded: true,
  });
  expect(
    await setup({ provider: { run: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }) } }),
  ).toMatchObject({ result: { kind: "refused", reason: "helper-failed", exitCode: 0 }, recorded: true });
});

test("work under a shared hold is refused before any engine call", async () => {
  const { result, calls, recorded } = await setup({ lock: "shared" });
  expect(result).toEqual({ kind: "refused", reason: "lock-not-held" });
  expect(calls).toEqual([]);
  expect(recorded).toBe(true);
});
