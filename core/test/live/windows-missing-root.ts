import { expect } from "bun:test";
import { lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ScenarioContextFactory } from "@lando/core/testing";
import { classifyManagedProviderMachine } from "@lando/engine/runtime/managed-provider-machine";
import { makeLandoPaths } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import { fileSyncVolumeName } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { decodeResultFrameEnvelope } from "./convergence-cli.ts";
import { binary, spawnRouteCommand, succeeded } from "./route-cli-live-support.ts";

const podman = async (...args: string[]) =>
  succeeded(
    await spawnRouteCommand(import.meta.dir, [join(makeLandoPaths().runtimeBinDir, "podman.exe"), ...args], {
      timeout: 30_000,
    }),
  );

// This lane owns the entire VM. Its always-run uninstall checks machine removal even
// after a failed start or timeout. Never fall back to pruning an engine on failure.
export const requireWindowsMachine = async () => {
  const env = process.env;
  expect(process.platform).toBe("win32");
  expect(process.arch).toBe("x64");
  expect(env.GITHUB_ACTIONS).toBe("true");
  expect(env.GITHUB_REPOSITORY).toBe("lando/v4-preview");
  expect(env.GITHUB_JOB).toBe("provider-integration-windows-x64");
  expect(env.RUNNER_ENVIRONMENT).toBe("github-hosted");
  expect(env.LANDO_TEST_APP_LIFECYCLE).toBe("lando");
  for (const key of [
    "DOCKER_HOST",
    "CONTAINER_HOST",
    "CONTAINER_CONNECTION",
    "PODMAN_CONNECTIONS_CONF",
    "LANDO_TEST_PODMAN_SOCKET",
    "LANDO_PROVIDER",
  ])
    expect(env[key], `Unexpected runtime override ${key}`).toBeUndefined();
  if (!env.RUNNER_TEMP || !env.GITHUB_WORKSPACE) throw new Error("Missing isolated Windows runner paths");
  expect(binary).toBe(join(env.GITHUB_WORKSPACE, "dist", "lando-windows-x64.exe"));
  const { roots } = makeLandoPaths();
  expect(resolve(roots.userConfRoot)).toBe(join(env.RUNNER_TEMP, "lando-conf"));
  expect(resolve(roots.userDataRoot)).toBe(join(env.RUNNER_TEMP, "lando-data"));
  expect(resolve(roots.userCacheRoot)).toBe(join(env.RUNNER_TEMP, "lando-cache"));
  expect(resolve(roots.systemPluginRoot)).toBe(join(env.RUNNER_TEMP, "lando-system-plugins"));
  expect(await realpath(roots.userDataRoot)).toBe(join(await realpath(env.RUNNER_TEMP), "lando-data"));
  const recorded = classifyManagedProviderMachine(roots.userDataRoot);
  expect(recorded.ownership).toBe("owned");
  const machine = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Tuple([
        Schema.Struct({
          Name: Schema.Literal("lando"),
          Created: Schema.NonEmptyString,
          State: Schema.Literal("running"),
          SSHConfig: Schema.Struct({ Port: Schema.Number, IdentityPath: Schema.NonEmptyString }),
        }),
      ]),
    ),
  )(await podman("machine", "inspect", "lando"))[0];
  expect(recorded.createdAt).toBe(machine.Created);
  const connections = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Array(
        Schema.Struct({
          Name: Schema.String,
          URI: Schema.String,
          Identity: Schema.String,
        }),
      ),
    ),
  )(await podman("system", "connection", "list", "--format=json"));
  expect(connections.filter(({ Name }) => Name === "lando-root")).toEqual([
    {
      Name: "lando-root",
      URI: `ssh://root@127.0.0.1:${machine.SSHConfig.Port}/run/podman/podman.sock`,
      Identity: machine.SSHConfig.IdentityPath,
    },
  ]);
  return machine.Created;
};

const engine = (...args: string[]) => podman("--connection", "lando-root", ...args);
const receiptPath = (name: string) =>
  join(
    makeLandoPaths().pluginStateDir("@lando/provider-lando"),
    "windows-sync-helpers",
    `${sha256Hex(JSON.stringify([name, "web", "app-mount"]))}.json`,
  );
const absent = async (path: string) => {
  await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
};

const receiptIdentity = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(3),
    data: Schema.Struct({
      phase: Schema.Literal("helper-created"),
      binding: Schema.Struct({ root: Schema.NonEmptyString, appName: Schema.NonEmptyString }),
      containerId: Schema.NonEmptyString,
      specDigest: Schema.NonEmptyString,
      helperNonce: Schema.NonEmptyString,
      volumeNonce: Schema.NonEmptyString,
    }),
  }),
);

const inspectCopy = async (name: string, root: string) => {
  const raw = await readFile(receiptPath(name), "utf8");
  const { data } = Schema.decodeUnknownSync(receiptIdentity)(raw);
  expect(data.binding).toEqual({ root, appName: name });
  const volume = fileSyncVolumeName(name, "web", "app-mount");
  const labels = (kind: string, nonce: string) => ({
    "dev.lando.provider": "lando",
    "dev.lando.app": name,
    "dev.lando.sync.service": "web",
    "dev.lando.sync.mount-key": "app-mount",
    "dev.lando.sync.kind": kind,
    "dev.lando.sync.spec-sha256": data.specDigest,
    "dev.lando.sync.nonce": nonce,
  });
  for (const value of [data.helperNonce, data.volumeNonce, data.specDigest, data.containerId])
    expect(value).toMatch(/^[a-f0-9]{64}$/u);
  expect(JSON.parse(await engine("container", "inspect", data.containerId))).toMatchObject([
    {
      Id: data.containerId,
      Config: { Labels: labels("helper", data.helperNonce) },
      State: { Running: true },
      Mounts: expect.arrayContaining([expect.objectContaining({ Name: volume, Destination: "/sync" })]),
    },
  ]);
  expect(JSON.parse(await engine("volume", "inspect", volume))).toMatchObject([
    { Name: volume, Labels: labels("volume", data.volumeNonce) },
  ]);
  return { raw, volume, id: data.containerId };
};

export const exerciseMissingRoot = (machine: string, sentinel: string, sentinelRoot: string) =>
  ScenarioContextFactory.e2e(
    {
      guideId: "native-app-lifecycle-live",
      scenarioId: "missing",
      render: false,
      e2eEnv: { ...process.env, LANDO_PROVIDER: "lando", LANDO_SCENARIO_E2E_BINARY: binary },
    },
    (scenario) =>
      Effect.gen(function* () {
        const name = `gone${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
        const root = join(scenario.testDir, name);
        const saved = join(scenario.testDir, "saved");
        const manifest = join(root, ".lando.yml");
        const journal = join(
          makeLandoPaths().roots.userDataRoot,
          "accelerated-starts",
          `${sha256Hex(JSON.stringify(JSON.stringify(["user", root])))}.json`,
        );
        // Gate failure interrupts apply after sync preparation. A readiness failure
        // after apply would have already cleared the pending start.
        const content = `name: ${name}
services:
  job:
    type: compose
    image: docker.io/library/busybox:1.37
    appMount: false
    command: [sh, -c, "exit 7"]
  web:
    type: nginx
    depends_on:
      job: {condition: service_completed_successfully}
`;
        const before = yield* Effect.promise(async () => {
          expect(await requireWindowsMachine()).toBe(machine);
          await mkdir(root);
          expect(await realpath(root)).toBe(root);
          await writeFile(manifest, content, { flag: "wx" });
          await absent(journal);
          await absent(receiptPath(name));
          return {
            sentinel: await inspectCopy(sentinel, sentinelRoot),
            dir: await lstat(root, { bigint: true }),
          };
        });
        const start = yield* scenario.runCli(["start", "--trust-project", "--format=json"], {
          cwd: root,
          timeoutMs: 300_000,
        });
        expect(start.exitCode, JSON.stringify(start)).toBe(1);
        expect(decodeResultFrameEnvelope(start.stdout)).toMatchObject({
          ok: false,
          error: { _tag: "ServiceStartError", details: { dependencyExit: { service: "job", exitCode: 7 } } },
        });
        const copy = yield* Effect.promise(async () => {
          const target = await inspectCopy(name, root);
          expect(JSON.parse(await readFile(journal, "utf8"))).toMatchObject({
            version: 3,
            data: {
              appId: name,
              appRoot: root,
              providerId: "lando",
              engineId: "mutagen",
              phase: "apply-intent",
              targets: [{ service: "web", mountKey: "app-mount", volumeName: target.volume }],
              sessions: [{ name: "web/app-mount" }],
            },
          });
          expect(await requireWindowsMachine()).toBe(machine);
          // Detach only our newly created directory. Keep the bytes for verification
          // until the scenario scope reclaims its own temporary workspace.
          await absent(saved);
          const current = await lstat(root, { bigint: true });
          expect(current.isDirectory()).toBe(true);
          expect(current.ino).toBeGreaterThan(0n);
          expect([current.dev, current.ino]).toEqual([before.dir.dev, before.dir.ino]);
          expect(await realpath(root)).toBe(root);
          expect((await lstat(manifest)).isFile()).toBe(true);
          expect(await readFile(manifest, "utf8")).toBe(content);
          await rename(root, saved);
          await absent(root);
          return target;
        }).pipe(Effect.uninterruptible);
        const destroy = yield* scenario.runCli(["destroy", "--root", root, "--volumes", "--yes"], {
          timeoutMs: 120_000,
        });
        expect(destroy.exitCode, JSON.stringify(destroy)).toBe(0);
        yield* Effect.promise(async () => {
          expect(await requireWindowsMachine()).toBe(machine);
          await absent(root);
          await absent(journal);
          await absent(receiptPath(name));
          const ids = (await engine("ps", "--all", "--no-trunc", "--format", "{{.ID}}")).split(/\r?\n/u);
          expect(ids).toContain(before.sentinel.id);
          expect(ids).not.toContain(copy.id);
          const volumes = (await engine("volume", "ls", "--format", "{{.Name}}")).split(/\r?\n/u);
          expect(volumes).toContain(before.sentinel.volume);
          expect(volumes).not.toContain(copy.volume);
          expect(await readFile(join(saved, ".lando.yml"), "utf8")).toBe(content);
          expect(await inspectCopy(sentinel, sentinelRoot)).toEqual(before.sentinel);
        });
      }),
  );
