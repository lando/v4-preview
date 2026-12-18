import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, opendir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type ScenarioContext, ScenarioContextFactory } from "@lando/core/testing";
import {
  TEMP_PODMAN_ROOT_SETUP_ARGS,
  markTempRootDirectory,
  retireTempRoots,
  tempPodmanRootEnv,
} from "@lando/engine/testing/temp-root-retirement";
import { errnoCode } from "@lando/sdk/errors";
import { CommandResultEnvelope } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { DoctorReportSchema } from "../../src/cli/commands/doctor-contract.ts";
import { infoEnvelope } from "./route-cli-live-support.ts";

const preferred = { http: 781, https: 782 };
const threshold =
  process.platform === "linux"
    ? Number(readFileSync("/proc/sys/net/ipv4/ip_unprivileged_port_start", "utf8"))
    : 0;
const plainBinary = resolve(
  process.env.LANDO_SCENARIO_E2E_BINARY ?? join(import.meta.dir, "../../dist/lando"),
);
const doctorEnvelope = Schema.fromJsonString(Schema.Struct({ result: DoctorReportSchema }));
const startFrame = Schema.fromJsonString(
  Schema.Struct({
    _tag: Schema.Literal("result"),
    envelope: CommandResultEnvelope,
  }),
);

const run = Effect.fnUntraced(function* (scenario: ScenarioContext, args: readonly string[]) {
  const result = yield* scenario.runCli([...args, "--format=json"], { timeoutMs: 300_000 });
  expect(result.exitCode, JSON.stringify(result)).toBe(0);
  return result.stdout;
});

const leftoverOwnership = async (directory: string) => {
  const findingLimit = 24;
  const pathLimit = 4096;
  const testUid = process.getuid?.();
  const foreignOwners: {
    readonly path: string;
    readonly uid: number;
    readonly gid: number;
    readonly mode: string;
  }[] = [];
  const unreadable: { readonly path: string; readonly error: string }[] = [];
  const pending = [directory];
  let truncated = false;
  for (const path of pending) {
    if (foreignOwners.length + unreadable.length === findingLimit) {
      truncated = true;
      break;
    }
    try {
      const stat = await lstat(path);
      if (stat.uid !== testUid) {
        foreignOwners.push({
          path,
          uid: stat.uid,
          gid: stat.gid,
          mode: (stat.mode & 0o7777).toString(8).padStart(4, "0"),
        });
      }
      if (!stat.isDirectory()) continue;
      for await (const entry of await opendir(path)) {
        if (pending.length === pathLimit) {
          truncated = true;
          break;
        }
        pending.push(join(path, entry.name));
      }
    } catch (cause) {
      if (errnoCode(cause) !== "ENOENT" && foreignOwners.length + unreadable.length < findingLimit) {
        unreadable.push({ path, error: String(cause) });
      }
    }
  }
  return { testUid, foreignOwners, unreadable, truncated };
};

for (const target of [
  {
    provider: "podman",
    socket: process.env.LANDO_TEST_PODMAN_SOCKET,
    binary: process.env.LANDO_TEST_CAP_BINARY,
    required: process.env.LANDO_TEST_REQUIRE_PORT_REFUSAL === "1",
  },
  {
    provider: "docker",
    socket: process.env.LANDO_TEST_DOCKER_SOCKET,
    binary: plainBinary,
    required: process.env.CI === "true" && process.env.LANDO_TEST_REQUIRE_PORT_REFUSAL === "1",
  },
] as const) {
  const available = target.socket !== undefined && target.binary !== undefined && threshold > preferred.https;
  test.skipIf(!available && !target.required)(
    target.provider === "podman"
      ? "routed start falls back when rootless Podman refuses a CLI-bindable port"
      : "routed start gets privileged ports through rootful Docker without CLI bind rights",
    async () => {
      const { provider, socket, binary } = target;
      if (!available || socket === undefined || binary === undefined)
        throw new Error(
          `${provider} needs a live socket, its compiled CLI, and an unprivileged port start above 782`,
        );
      if (provider === "docker") {
        expect(() => {
          Bun.listen({ hostname: "127.0.0.1", port: preferred.http, socket: { data() {} } }).stop(true);
        }).toThrow(expect.objectContaining({ code: expect.stringMatching(/^(?:EACCES|EPERM)$/u) }));
      }
      const endpoint = socket.replace(/^unix:\/\//u, "");
      const directory = await mkdtemp(join(tmpdir(), "ldr-refused-"));
      await markTempRootDirectory(directory);
      const env = {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("LANDO_"))),
        ...tempPodmanRootEnv(directory, endpoint),
        LANDO_PROVIDER: provider,
        LANDO_CONFIG__default_provider_id: provider,
        LANDO_TEST_PODMAN_SOCKET: provider === "podman" ? endpoint : undefined,
        LANDO_TEST_DOCKER_SOCKET: provider === "docker" ? endpoint : undefined,
        LANDO_SCENARIO_E2E_BINARY: resolve(binary),
        LANDO_ROUTER_HTTP_PORT: String(preferred.http),
        LANDO_ROUTER_HTTPS_PORT: String(preferred.https),
        HOME: join(directory, "home"),
        CAROOT: join(directory, "ca"),
      };
      // A real home already exists; rootful Docker would otherwise create it as root for the ~/.ssh bind (#3119).
      await mkdir(env.HOME);
      const [body] = await Promise.allSettled([
        Effect.runPromise(
          ScenarioContextFactory.e2e(
            {
              guideId: "router-engine-refusal-live",
              scenarioId: provider,
              render: false,
              e2eEnv: env,
            },
            Effect.fnUntraced(function* (scenario) {
              const name = `router-refusal-${crypto.randomUUID().slice(0, 8)}`;
              yield* Effect.tryPromise(() =>
                Bun.write(
                  join(scenario.testDir, ".lando.yml"),
                  [
                    `name: ${name}`,
                    "runtime: 4",
                    `provider: ${provider}`,
                    "services:",
                    "  web:",
                    "    type: nginx",
                    "    webroot: .",
                    "    routes:",
                    `      - hostname: ${name}.lndo.site`,
                    "        scheme: both",
                    "",
                  ].join("\n"),
                ),
              );
              yield* Effect.tryPromise(() => Bun.write(join(scenario.testDir, "index.html"), name));
              const [setup, _provider, ...setupFlags] = TEMP_PODMAN_ROOT_SETUP_ARGS;
              yield* run(scenario, [setup, `--provider=${provider}`, ...setupFlags]);
              yield* Effect.addFinalizer(() =>
                scenario.runCli(["destroy", "--yes", "--format=json"]).pipe(Effect.asVoid, Effect.orDie),
              );
              const started = yield* run(scenario, ["start"]);
              const { result } = Schema.decodeUnknownSync(infoEnvelope)(yield* run(scenario, ["info"]));
              const routes = result.services.find(({ service }) => service === "web")?.routes ?? [];
              const portFor = (protocol: "http" | "https") => {
                const route = routes.find((route) => route.protocol === protocol && "url" in route);
                if (route === undefined || !("url" in route))
                  throw new Error(`No assigned ${protocol} route in lando info`);
                return Number(new URL(route.url).port || (protocol === "http" ? 80 : 443));
              };
              if (provider === "docker") {
                expect({ http: portFor("http"), https: portFor("https") }).toEqual(preferred);
              } else {
                const { result: doctor } = Schema.decodeUnknownSync(doctorEnvelope)(
                  yield* run(scenario, ["doctor", "--section=subsystems"]),
                );
                const router = doctor.checks.find(
                  ({ name, section }) => name === "router" && section === "subsystems",
                );
                expect(router?.context).toMatchObject({
                  acquisitionMode: "fallback",
                  httpFallbackReason: "permission-denied",
                  httpRefusedBy: "engine",
                  httpPort: String(portFor("http")),
                  httpsPort: String(portFor("https")),
                });
                expect(portFor("http")).not.toBe(preferred.http);
                expect(portFor("https")).not.toBe(preferred.https);
                const { envelope } = Schema.decodeUnknownSync(startFrame)(started.trim().split("\n").at(-1));
                expect(envelope.warnings?.map(({ code }) => code) ?? []).not.toContain(
                  "LANDO_ROUTER_PORT_OCCUPIED",
                );
              }
            }),
          ),
        ),
      ]);
      const [retirement] = await Promise.allSettled([
        retireTempRoots({ directory, endpoint, command: [plainBinary], env }),
      ]);
      if (
        retirement.status === "fulfilled" &&
        retirement.value.retained.length === 0 &&
        retirement.value.failed.length === 0
      ) {
        if (body.status === "rejected") throw body.reason;
        return;
      }

      const report =
        retirement.status === "rejected" ? { error: String(retirement.reason) } : retirement.value;
      const ownership = await leftoverOwnership(directory);
      const cleanupMessage = `Temporary root retirement failed: ${JSON.stringify({ directory, ...report, ...ownership })}`;
      switch (body.status) {
        case "fulfilled":
          throw new Error(`Scenario passed.\n${cleanupMessage}`);
        case "rejected":
          throw new AggregateError(
            [body.reason, new Error(cleanupMessage)],
            `Scenario failed: ${String(body.reason)}\n${cleanupMessage}`,
          );
      }
    },
    360_000,
  );
}
