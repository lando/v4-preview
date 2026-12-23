import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { isAddressedRoute } from "@lando/engine/operations/service-connections";
import { InfoAppResult } from "@lando/sdk/schema";
import { Schema } from "effect";

import { isScannerLiveEligible, managedProviderSocketPath } from "./scanner-live-fixture.ts";

const binary = resolve(process.env.LANDO_SCENARIO_E2E_BINARY ?? join(import.meta.dir, "../../dist/lando"));
const prerequisite =
  process.platform !== "linux"
    ? "The managed runtime's per-data-root isolation is Linux-only."
    : !isScannerLiveEligible()
      ? `Set LANDO_TEST_PODMAN_SOCKET to the answering managed socket ${managedProviderSocketPath} and preserve that installation's LANDO_USER_* roots.`
      : Bun.which(binary) === null
        ? `Build the compiled CLI or set LANDO_SCENARIO_E2E_BINARY; missing ${binary}.`
        : Bun.which("curl") === null
          ? "Install curl in the live-test environment."
          : undefined;

const LaunchState = Schema.fromJsonString(
  Schema.Struct({ env: Schema.Struct({ XDG_RUNTIME_DIR: Schema.optional(Schema.String) }) }),
);
const Acquisition = Schema.fromJsonString(
  Schema.Struct({ httpPort: Schema.Number, httpsPort: Schema.Number }),
);
const InfoEnvelope = Schema.fromJsonString(
  Schema.Struct({ ok: Schema.Literal(true), result: InfoAppResult }),
);
const UninstallEnvelope = Schema.fromJsonString(
  Schema.Struct({
    ok: Schema.Literal(true),
    result: Schema.Struct({
      steps: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          target: Schema.String,
          status: Schema.String,
          detail: Schema.optional(Schema.String),
        }),
      ),
      engines: Schema.optional(
        Schema.Array(
          Schema.Struct({
            provider: Schema.String,
            scope: Schema.String,
            placement: Schema.optional(Schema.String),
            inspection: Schema.Struct({
              status: Schema.String,
              counts: Schema.optional(
                Schema.Struct({ container: Schema.Number, pod: Schema.optional(Schema.Number) }),
              ),
            }),
          }),
        ),
      ),
    }),
  }),
);
const FailedUninstallEnvelope = Schema.fromJsonString(
  Schema.Struct({
    ok: Schema.Literal(false),
    error: Schema.Struct({
      _tag: Schema.Literal("UninstallRelocatedStorageError"),
      message: Schema.String,
      remediation: Schema.String,
      entry: Schema.Literals(["runtime", "storage"]),
      link: Schema.String,
      target: Schema.optionalKey(Schema.String),
      dataRoot: Schema.String,
    }),
  }),
);

const HELPER_PATHS = [
  "/etc/systemd/system/lando-proxy-http.socket",
  "/etc/systemd/system/lando-proxy-http.service",
  "/etc/systemd/system/lando-proxy-https.socket",
  "/etc/systemd/system/lando-proxy-https.service",
] as const;

type Roots = { readonly data: string; readonly conf: string; readonly cache: string };

const inheritedRoots = (): Roots => {
  const data = process.env.LANDO_USER_DATA_ROOT;
  const conf = process.env.LANDO_USER_CONF_ROOT;
  const cache = process.env.LANDO_USER_CACHE_ROOT;
  if (data === undefined || conf === undefined || cache === undefined) {
    throw new Error(
      "The live job must export LANDO_USER_DATA_ROOT, LANDO_USER_CONF_ROOT, and LANDO_USER_CACHE_ROOT.",
    );
  }
  return { data, conf, cache };
};

// The managed service records the private runtime dir it launched with; a pre-isolation service has none.
const runtimeDirOf = (roots: Roots): string => {
  const recorded = Schema.decodeUnknownSync(LaunchState)(
    readFileSync(join(roots.data, "runtime/run/podman.pid.launch.json"), "utf8"),
  ).env.XDG_RUNTIME_DIR;
  return recorded ?? `/run/user/${process.getuid?.() ?? 0}`;
};

const pausePid = (runtimeDir: string): number =>
  Number(readFileSync(join(runtimeDir, "libpod/tmp/pause.pid"), "utf8").trim());

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const environOf = (pid: number): readonly string[] =>
  readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");

const acquisitionOf = (roots: Roots) =>
  Schema.decodeUnknownSync(Acquisition)(
    readFileSync(join(roots.data, "global/proxy-traefik/dynamic/.lando-port-acquisition.json"), "utf8"),
  );

const helperDigests = (): readonly string[] =>
  HELPER_PATHS.map((path) =>
    existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "absent",
  );

const spawnText = async (
  argv: readonly string[],
  cwd: string,
  env: Record<string, string>,
  timeout: number,
) => {
  const proc = Bun.spawn([...argv], {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout,
    killSignal: "SIGKILL",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

// Embedded Bun uses BUN_BE_BUN=1; compiled CLI children must dispatch Lando instead.
const cliEnv = (roots: Roots, extra: Record<string, string> = {}): Record<string, string> => ({
  ...Object.fromEntries(
    Object.entries(process.env).flatMap(([key, value]) =>
      key === "BUN_BE_BUN" || value === undefined ? [] : [[key, value]],
    ),
  ),
  LANDO_USER_DATA_ROOT: roots.data,
  LANDO_USER_CONF_ROOT: roots.conf,
  LANDO_USER_CACHE_ROOT: roots.cache,
  LANDO_PROVIDER: "lando",
  ...extra,
});

const lando = async (
  roots: Roots,
  cwd: string,
  args: readonly string[],
  options: { readonly timeout?: number; readonly env?: Record<string, string> } = {},
) => {
  const result = await spawnText(
    [binary, ...args, "--format=json"],
    cwd,
    cliEnv(roots, options.env),
    options.timeout ?? 120_000,
  );
  expect(result.exitCode, JSON.stringify({ args, ...result })).toBe(0);
  return result.stdout.trim().split("\n").at(-1) ?? "";
};

const managedPodman = async (roots: Roots, cwd: string, args: readonly string[]): Promise<string> => {
  const result = await spawnText(
    [join(roots.data, "runtime", "bin", "podman"), "--remote", ...args],
    cwd,
    {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      CONTAINER_HOST: `unix://${join(roots.data, "runtime", "run", "podman.sock")}`,
    },
    120_000,
  );
  expect(result.exitCode, JSON.stringify({ args, ...result })).toBe(0);
  return result.stdout.trim();
};

const managedApiAnswers = async (roots: Roots): Promise<boolean> => {
  const result = await spawnText(
    [
      "curl",
      "--silent",
      "--max-time",
      "5",
      "--unix-socket",
      join(roots.data, "runtime/run/podman.sock"),
      "http://d/_ping",
    ],
    "/",
    { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    10_000,
  );
  return result.exitCode === 0 && result.stdout.trim() === "OK";
};

describe.serial("two Lando data roots on one host", () => {
  test.skipIf(prerequisite !== undefined && process.env.LANDO_GUIDE_E2E !== "1")(
    "a second data root runs, routes, powers off, and purges without touching the first",
    async () => {
      if (prerequisite !== undefined) throw new Error(prerequisite);
      const first = inheritedRoots();
      const scratch = await mkdtemp(join(tmpdir(), "ldr-"));
      const second: Roots = { data: join(scratch, "d"), conf: join(scratch, "c"), cache: join(scratch, "k") };
      expect(second.data).not.toBe(first.data);
      // A shell that points Podman at some other daemon must not leak into the managed runtime.
      const hostileShell = { CONTAINER_HOST: "unix:///nonexistent/lando-isolation.sock" };
      const app = join(scratch, "app");
      const name = `isolation-${crypto.randomUUID().slice(0, 8)}`;
      const body = `second-root-${crypto.randomUUID()}`;
      let passed = false;
      try {
        // Given: the first root's router holds its pair and its runtime has a pause process.
        await lando(first, scratch, ["global:start"], { timeout: 300_000 });
        const firstRuntimeDir = runtimeDirOf(first);
        const firstPause = pausePid(firstRuntimeDir);
        const firstPorts = acquisitionOf(first);
        const firstAcquisition = readFileSync(
          join(first.data, "global/proxy-traefik/dynamic/.lando-port-acquisition.json"),
          "utf8",
        );
        const helperBefore = helperDigests();
        expect(isAlive(firstPause)).toBe(true);

        // When: a second root sets up its own managed runtime and starts a routed app.
        await lando(
          second,
          scratch,
          ["setup", "--yes", "--skip-install-ca", "--skip-shell-integration", "--skip-file-sync"],
          { timeout: 600_000, env: hostileShell },
        );
        const secondRuntimeDir = runtimeDirOf(second);
        const secondPause = pausePid(secondRuntimeDir);
        await mkdir(join(app, "public"), { recursive: true });
        await Bun.write(join(app, "public/index.html"), body);
        await Bun.write(
          join(app, ".lando.yml"),
          [`name: ${name}`, "services:", "  web:", "    type: nginx", "    webroot: public", ""].join("\n"),
        );
        await lando(second, app, ["start"], { timeout: 300_000, env: hostileShell });
        const info = Schema.decodeUnknownSync(InfoEnvelope)(await lando(second, app, ["info"]));
        const route = info.result.services
          .find((service) => service.service === "web")
          ?.routes.find(isAddressedRoute);
        if (route === undefined) {
          throw new Error(`info published no assigned route for ${name}`);
        }
        const url = new URL(route.url);
        const served = await spawnText(
          [
            "curl",
            "--silent",
            "--fail",
            "--noproxy",
            "*",
            "--max-time",
            "10",
            "--resolve",
            `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}:127.0.0.1`,
            // Trust relaxation is confined to this unique fixture host.
            ...(url.protocol === "https:" ? ["--insecure"] : []),
            url.toString(),
          ],
          app,
          { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          15_000,
        );

        // Then: the second root has its own runtime dir, pause process, and router ports, and serves its app.
        expect(secondRuntimeDir).not.toBe(firstRuntimeDir);
        expect(secondPause).not.toBe(firstPause);
        expect(environOf(secondPause)).toContain(`XDG_RUNTIME_DIR=${secondRuntimeDir}`);
        const secondPorts = acquisitionOf(second);
        expect([secondPorts.httpPort, secondPorts.httpsPort]).not.toContain(firstPorts.httpPort);
        expect([secondPorts.httpPort, secondPorts.httpsPort]).not.toContain(firstPorts.httpsPort);
        expect(served.stdout).toBe(body);

        // And: start after poweroff relaunches the second runtime.
        await lando(second, app, ["poweroff", "--yes"], { timeout: 300_000 });
        expect(isAlive(secondPause)).toBe(false);
        await lando(second, app, ["start"], { timeout: 300_000 });

        // And: before the final purge, leave unlabeled leftovers in the running runtime.
        const strayPodman = (args: readonly string[]) => managedPodman(second, scratch, args);
        const straySuffix = crypto.randomUUID().slice(0, 8);
        const strayName = `stray-${straySuffix}`;
        const strayPod = `stray-pod-${straySuffix}`;
        const strayVolume = `stray-volume-${straySuffix}`;
        const strayImage = (await strayPodman(["images", "--quiet"])).split(/\r?\n/u).find(Boolean);
        if (strayImage === undefined)
          throw new Error("second root runtime has no image to start a stray container");
        await strayPodman(["volume", "create", strayVolume]);
        await strayPodman(["pod", "create", "--name", strayPod]);
        await strayPodman([
          "run",
          "-d",
          "--name",
          strayName,
          "--label",
          "stray=1",
          "-v",
          `/anon-${straySuffix}`,
          "--entrypoint",
          "sleep",
          strayImage,
          "300",
        ]);
        const strayPid = Number(
          (await strayPodman(["inspect", "--format", "{{.State.Pid}}", strayName])).trim(),
        );
        expect(Number.isInteger(strayPid) && strayPid > 0).toBe(true);
        const containerCount = (await strayPodman(["ps", "--all", "--quiet", "--no-trunc"]))
          .split(/\r?\n/u)
          .filter(Boolean).length;

        // And: purging the second root without poweroff removes the private storage and leftovers,
        // touching only the second root.
        const plan = Schema.decodeUnknownSync(UninstallEnvelope)(
          await lando(second, scratch, ["uninstall", "--dry-run", "--purge"]),
        );
        const runningDetail = plan.result.steps.find((step) => step.id === "running-apps")?.detail ?? "";
        expect(plan.result.steps.find((step) => step.id === "user-data-root")?.target).toBe(second.data);
        expect(plan.result.steps.find((step) => step.id === "running-apps")?.status).toBe("owned");
        const privateEngine = plan.result.engines?.find((engine) => engine.scope === "private-storage");
        expect(privateEngine).toMatchObject({
          provider: "lando",
          placement: "linux-runtime",
          inspection: { status: "inspected", counts: { pod: 1, container: containerCount } },
        });
        expect(runningDetail).not.toContain("1 pod");
        await lando(second, scratch, ["uninstall", "--yes", "--purge"], { timeout: 300_000 });
        expect(existsSync(secondRuntimeDir)).toBe(false);
        expect(existsSync(second.data)).toBe(false);
        expect(isAlive(strayPid)).toBe(false);

        expect(isAlive(firstPause)).toBe(true);
        expect(await managedApiAnswers(first)).toBe(true);
        expect(
          readFileSync(join(first.data, "global/proxy-traefik/dynamic/.lando-port-acquisition.json"), "utf8"),
        ).toBe(firstAcquisition);
        expect(helperDigests()).toEqual(helperBefore);
        passed = true;
      } finally {
        if (existsSync(second.data)) {
          await spawnText([binary, "poweroff", "--yes"], scratch, cliEnv(second), 300_000);
          await spawnText([binary, "uninstall", "--yes", "--purge"], scratch, cliEnv(second), 300_000);
        }
        // A failed run can leave storage the purge never reached; keep that run's own error visible.
        await rm(scratch, { recursive: true, force: true }).catch(async (error: unknown) => {
          const uid = String(process.getuid?.() ?? 0);
          const blockers = await spawnText(
            ["find", scratch, "(", "!", "-uid", uid, "-o", "!", "-perm", "-u+w", ")"],
            "/",
            { PATH: process.env.PATH ?? "/usr/bin:/bin" },
            30_000,
          );
          const detail = `Could not remove ${scratch}; entries this user does not own or cannot write:\n${blockers.stdout}`;
          if (passed) throw new Error(detail, { cause: error });
          console.error(detail, error);
        });
      }
    },
    1_800_000,
  );

  test.skipIf(prerequisite !== undefined && process.env.LANDO_GUIDE_E2E !== "1")(
    "purge refuses relocated runtime storage and the documented remediation restores purge",
    async () => {
      if (prerequisite !== undefined) throw new Error(prerequisite);
      const first = inheritedRoots();
      const scratch = await mkdtemp(join(tmpdir(), "ldr-relocated-"));
      const relocated: Roots = {
        data: join(scratch, "d"),
        conf: join(scratch, "c"),
        cache: join(scratch, "k"),
      };
      const runtimeStorage = join(relocated.data, "runtime", "storage");
      const relocatedStorage = join(relocated.data, "relocated-storage");
      const app = join(scratch, "app");
      const name = `isolation-relocated-${crypto.randomUUID().slice(0, 8)}`;
      try {
        // Given: a fresh root runs an app normally, then powers off.
        await lando(
          relocated,
          scratch,
          ["setup", "--yes", "--skip-install-ca", "--skip-shell-integration", "--skip-file-sync"],
          { timeout: 600_000 },
        );
        await mkdir(join(app, "public"), { recursive: true });
        await Bun.write(join(app, "public/index.html"), "relocated");
        await Bun.write(
          join(app, ".lando.yml"),
          [`name: ${name}`, "services:", "  web:", "    type: nginx", "    webroot: public", ""].join("\n"),
        );
        await lando(relocated, app, ["start"], { timeout: 300_000 });
        await lando(relocated, app, ["poweroff", "--yes"], { timeout: 300_000 });

        // When: its storage moves by a same-filesystem rename and is reached through a link,
        // and the app starts again against that relocated storage.
        await rename(runtimeStorage, relocatedStorage);
        symlinkSync(relocatedStorage, runtimeStorage);
        await lando(relocated, app, ["start"], { timeout: 300_000 });
        const relocatedAppContainers = await managedPodman(relocated, scratch, [
          "ps",
          "--all",
          "--quiet",
          "--filter",
          `label=dev.lando.app-root=${app}`,
        ]);
        expect(relocatedAppContainers).not.toBe("");
        const pause = pausePid(runtimeDirOf(relocated));
        expect(isAlive(pause)).toBe(true);

        // Then: the dry run reports a manual running-apps step with the refusal and remediation.
        const plan = Schema.decodeUnknownSync(UninstallEnvelope)(
          await lando(relocated, scratch, ["uninstall", "--dry-run", "--purge"]),
        );
        const running = plan.result.steps.find((step) => step.id === "running-apps");
        expect(running?.status).toBe("manual");
        expect(running?.detail).toContain("symbolic link");
        expect(running?.detail).toContain("move the storage back to a real directory");
        expect(running?.detail).toContain("lando uninstall --purge --dry-run");
        expect(running?.detail).toContain("lando uninstall --purge --yes");

        // And: an executing purge refuses with the structured error and leaves everything intact.
        const refusal = await spawnText(
          [binary, "uninstall", "--yes", "--purge", "--format=json"],
          scratch,
          cliEnv(relocated),
          300_000,
        );
        expect(refusal.exitCode).not.toBe(0);
        const failed = Schema.decodeUnknownSync(FailedUninstallEnvelope)(
          refusal.stdout.trim().split("\n").at(-1) ?? "",
        );
        expect(failed.error._tag).toBe("UninstallRelocatedStorageError");
        expect(failed.error.entry).toBe("storage");
        expect(failed.error.link).toBe(runtimeStorage);
        expect(failed.error.target).toBe(relocatedStorage);
        expect(failed.error.dataRoot).toBe(relocated.data);
        expect(failed.error.message).toContain("symbolic link");
        expect(failed.error.remediation).toContain("move the storage back to a real directory");
        expect(failed.error.remediation).toContain("lando uninstall --purge --dry-run");
        expect(failed.error.remediation).toContain("lando uninstall --purge --yes");
        expect(lstatSync(runtimeStorage).isSymbolicLink()).toBe(true);
        expect(lstatSync(relocatedStorage).isDirectory()).toBe(true);
        expect(existsSync(relocated.data)).toBe(true);
        expect(isAlive(pause)).toBe(true);
        expect(
          await managedPodman(relocated, scratch, [
            "ps",
            "--all",
            "--quiet",
            "--filter",
            `label=dev.lando.app-root=${app}`,
          ]),
        ).not.toBe("");

        // And: the remediation in the message restores a purgeable layout and purge succeeds.
        await lando(relocated, scratch, ["poweroff", "--yes"], { timeout: 300_000 });
        await unlink(runtimeStorage);
        await rename(relocatedStorage, runtimeStorage);
        await lando(relocated, scratch, ["uninstall", "--yes", "--purge"], { timeout: 300_000 });
        expect(existsSync(relocated.data)).toBe(false);
        expect(existsSync(runtimeStorage)).toBe(false);
        expect(existsSync(first.data)).toBe(true);
      } finally {
        await spawnText([binary, "poweroff", "--yes"], scratch, cliEnv(relocated), 300_000).catch(
          () => undefined,
        );
        // Purge refuses the relocated layout, so restore it first when the test stopped mid-way.
        if (
          existsSync(relocatedStorage) &&
          lstatSync(runtimeStorage, { throwIfNoEntry: false })?.isSymbolicLink()
        ) {
          await unlink(runtimeStorage);
          await rename(relocatedStorage, runtimeStorage);
        }
        if (existsSync(relocated.data)) {
          const purge = await spawnText(
            [binary, "uninstall", "--yes", "--purge"],
            scratch,
            cliEnv(relocated),
            300_000,
          );
          if (purge.exitCode !== 0)
            console.error(
              `relocated-storage cleanup purge failed; ${scratch} kept:`,
              purge.stderr || purge.stdout,
            );
        }
        // Only the app source remains once purge removed the data root and its Podman storage.
        if (!existsSync(relocated.data)) await rm(scratch, { recursive: true, force: true });
      }
    },
    1_800_000,
  );
});
