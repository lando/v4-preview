import { expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { ScenarioContextFactory } from "@lando/core/testing";
import { makeLandoPaths } from "@lando/paths";
import { Effect, Schema } from "effect";

import { binary, infoEnvelope, spawnRouteCommand, succeeded } from "./route-cli-live-support.ts";
import { exerciseMissingRoot, requireWindowsMachine } from "./windows-missing-root.ts";

// Setup must already have run on this host. Opting in makes a missing engine a failure, not a skip.
const provider = Schema.decodeUnknownSync(Schema.UndefinedOr(Schema.Literals(["lando", "docker"])))(
  process.env.LANDO_TEST_APP_LIFECYCLE || undefined,
);

const engineCommand = (): readonly string[] => {
  if (provider === "docker") return ["docker"];
  const paths = makeLandoPaths();
  return process.platform === "win32"
    ? [join(paths.runtimeBinDir, "podman.exe"), "--connection", "lando-root"]
    : [join(paths.runtimeBinDir, "podman"), "--url", `unix://${paths.providerSocketPath}`];
};

const engineRows = async (args: readonly string[], format: string, appName: string) =>
  succeeded(
    await spawnRouteCommand(import.meta.dir, [...engineCommand(), ...args, "--format", format], {
      timeout: 30_000,
    }),
  )
    .split(/\r?\n/u)
    .filter((row) => row.includes(appName));

// The labels name the app where the resource name does not: Windows networks have digest names.
const appResources = async (appName: string) => ({
  containers: await engineRows(["ps", "--all"], "{{.Names}} {{.Labels}}", appName),
  volumes: await engineRows(["volume", "ls"], "{{.Name}} {{.Labels}}", appName),
  networks: await engineRows(["network", "ls"], "{{.Name}} {{.Labels}}", appName),
});

test.skipIf(provider === undefined)(
  "an app starts, serves its route, shares its files, restarts, and leaves nothing behind",
  () => {
    const name = `native-${crypto.randomUUID().slice(0, 12)}`;
    const e2eEnv = { ...process.env, LANDO_PROVIDER: provider, LANDO_SCENARIO_E2E_BINARY: binary };
    return Effect.runPromise(
      ScenarioContextFactory.e2e(
        { guideId: "native-app-lifecycle-live", scenarioId: "app", render: false, e2eEnv },
        (scenario) =>
          Effect.gen(function* () {
            const managedWindows = process.platform === "win32" && provider === "lando";
            const machine =
              managedWindows && process.env.GITHUB_JOB === "provider-integration-windows-x64"
                ? yield* Effect.promise(requireWindowsMachine)
                : undefined;
            if (managedWindows && !machine)
              console.warn("Skipping missing-root cleanup outside the disposable Windows CI job.");
            const lando = (args: readonly string[], timeoutMs: number) =>
              scenario.runCli(args, { timeoutMs }).pipe(
                Effect.map((result) => {
                  expect(result.exitCode, JSON.stringify(result)).toBe(0);
                  return result.stdout;
                }),
              );
            const exec = (script: string) => lando(["exec", "web", "--", "sh", "-c", script], 60_000);
            const resources = Effect.promise(() => appResources(name));
            const index = join(scenario.testDir, "public", "index.html");
            const write = (content: string) => Effect.promise(() => Bun.write(index, content));
            const page = Effect.promise(() => readFile(index, "utf8"));
            const expectServed = Effect.fnUntraced(function* (content: string) {
              const { status, body } = yield* scenario.fetch({ url: "{{route:web}}" });
              expect({ status, body }).toEqual({ status: 200, body: content });
            });

            yield* Effect.promise(() => mkdir(join(scenario.testDir, "public")));
            yield* write("from the host");
            yield* Effect.promise(() =>
              Bun.write(
                join(scenario.testDir, ".lando.yml"),
                [
                  `name: ${name}`,
                  "services:",
                  "  web:",
                  "    type: nginx",
                  "    webroot: public",
                  '    security_opt: ["seccomp:./profile.json"]',
                  "    storage:",
                  "      - store: data",
                  "        target: /data",
                  "    routes:",
                  `      - hostname: ${name}.lndo.site`,
                  "",
                ].join("\n"),
              ),
            );
            // Podman opens the profile itself, and on Windows it runs in a machine with other paths.
            yield* Effect.promise(() =>
              Bun.write(
                join(scenario.testDir, "profile.json"),
                '{"defaultAction":"SCMP_ACT_ALLOW","syscalls":[{"names":["mknod","mknodat"],"action":"SCMP_ACT_ERRNO"}]}',
              ),
            );
            let destroyed = false;
            yield* Effect.addFinalizer(() =>
              destroyed ? Effect.void : Effect.ignore(lando(["destroy", "--yes"], 120_000)),
            );

            yield* lando(["start", "--trust-project"], 300_000);
            if (managedWindows) {
              // The file checks below must exercise Mutagen's private Docker CLI transport on Windows.
              const { result } = Schema.decodeUnknownSync(infoEnvelope)(
                yield* lando(["info", "--format=json"], 60_000),
              );
              const applied = result.fileSync?.applied;
              expect(applied?.engineId).toBe("mutagen");
              expect(applied?.services.find(({ service }) => service === "web")?.mode).toBe("accelerated");
            }
            yield* expectServed("from the host");
            expect(yield* exec("mkfifo /tmp/pipe 2>&1 || true")).toContain("Operation not permitted");
            expect(yield* exec("cat /app/public/index.html")).toContain("from the host");
            yield* exec("printf 'from the container' > /app/public/index.html && echo kept > /data/proof");
            expect(yield* page).toBe("from the container");
            yield* expectServed("from the container");

            const running = yield* resources;
            expect(running.containers).not.toEqual([]);
            expect(running.volumes).not.toEqual([]);
            expect(running.networks).not.toEqual([]);

            yield* lando(["stop"], 120_000);
            // The file sync helper keeps running while an app is stopped.
            const stillRunning = yield* Effect.promise(() => engineRows(["ps"], "{{.Names}}", name));
            expect(stillRunning.filter((row) => !row.startsWith("lando-sync-"))).toEqual([]);
            yield* lando(["start"], 300_000);
            yield* expectServed("from the container");
            expect(yield* exec("cat /data/proof")).toContain("kept");

            if (machine) {
              yield* exerciseMissingRoot(machine, name, scenario.testDir);
              yield* expectServed("from the container");
              expect(yield* exec("cat /data/proof")).toContain("kept");
              expect(yield* page).toBe("from the container");
            }

            yield* lando(["destroy", "--yes"], 120_000);
            destroyed = true;
            expect(yield* resources).toEqual({ containers: [], volumes: [], networks: [] });
            expect(yield* page).toBe("from the container");
          }),
        // Interrupt and reap CLI children before Bun abandons the test. Leave
        // time for bounded ownership probes and the original app finalizer.
      ).pipe(Effect.timeout("14 minutes")),
    );
  },
  19 * 60_000,
);
