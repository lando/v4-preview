import { describe, expect, test } from "bun:test";
import { redactProviderError } from "@lando/redaction/provider-error";
import { RedactionService, createStandaloneRedactor, makeRedactionService } from "@lando/redaction/service";
import { FailureRoleAnnotation, failureOutcomeFromCause } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { ProviderInternalError, ServiceStartError } from "@lando/sdk/errors";
import { LOG_LINE_TRUNCATED_MARKER } from "@lando/sdk/log-follow";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type ListenerAuthority,
  PortNumber,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { makeAppPlanFixture, makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import type { EngineHttpRequest, PodmanApiClient } from "../src/engine-api.ts";
import { containerOwnershipLabels } from "../src/native-ownership.ts";
import { serviceContainerName } from "../src/plan.ts";
import { StartFailureLogRedactor, runtimeDiagnosticContext } from "../src/redact.ts";
import { ownedNetworkInspection } from "./network-inspection-fixture.ts";
import { installSupervisedExecFixture, supervisedExecFixtureOptions } from "./support/exec-supervision.ts";
import { APPLY_REMEDIATION, bringUp } from "./support/service-creation.ts";

const providerId = ProviderId.make("lando");
const ctx = { providerId: "podman", remediation: "Run `lando setup` and retry.", env: {} } as const;
const appId = AppId.make("bring-up-log-tail-app");
const slug = "bring-up-log-tail-app";
const webName = ServiceName.make("web");
const dbName = ServiceName.make("db");
const dependencyRemediation =
  "Run `lando logs -s db` to diagnose dependency db, fix it, then run `lando start`; it reuses what this attempt created.";
const authority = (setting: string): ListenerAuthority => ({
  owner: "launcher",
  daemon: "postgres",
  port: 5432,
  setting,
});
const textEncoder = new TextEncoder();

const servicePlan = (
  name: ServicePlan["name"],
  overrides: Partial<Omit<ServicePlan, "nonSqlCreds" | "sqlite">> = {},
): ServicePlan =>
  makeServicePlanFixture({
    name,
    type: "generic",
    provider: providerId,
    artifact: { kind: "ref", ref: "debian:12.11-slim" },
    ...overrides,
  });

const standalonePlan = (): AppPlan =>
  makeExecutableAppPlanFixture({
    id: appId,
    name: "Bring Up Log Tail App",
    slug,
    root: AbsolutePath.make("/tmp/bring-up-log-tail-app"),
    provider: providerId,
    services: { [webName]: servicePlan(webName) },
  });

const dependentPlan = (): AppPlan => {
  const db = servicePlan(dbName, {
    healthcheck: {
      kind: "command",
      command: ["pg_isready"],
      intervalSeconds: 0,
      timeoutSeconds: 5,
      retries: 1,
    },
  });
  const web = servicePlan(webName, {
    dependsOn: [{ service: dbName, condition: "service_healthy", required: true }],
  });
  return makeExecutableAppPlanFixture({
    id: appId,
    name: "Bring Up Log Tail App",
    slug,
    root: AbsolutePath.make("/tmp/bring-up-log-tail-app"),
    provider: providerId,
    services: { [web.name]: web, [db.name]: db },
    primaryService: undefined,
  });
};

const rawConsole = (line: string): Uint8Array => textEncoder.encode(`2026-10-10T00:00:00Z ${line}\n`);

const consoleFrame = (stream: 1 | 2, text: string): Uint8Array => {
  const payload = textEncoder.encode(text);
  const frame = new Uint8Array(8 + payload.length);
  frame[0] = stream;
  new DataView(frame.buffer).setUint32(4, payload.length);
  frame.set(payload, 8);
  return frame;
};

const logsQuery = (path: string): URLSearchParams => new URLSearchParams(path.split("?")[1] ?? "");

const makeApi = (options: {
  readonly failedStarts?: ReadonlyArray<string>;
  readonly startFailureBody?: string;
  readonly healthExitCode?: number;
  readonly completionExitCode?: number;
  readonly completionRestartCounts?: ReadonlyArray<number | undefined>;
  readonly createStatus?: number;
  readonly logsFor?: Readonly<Record<string, ReadonlyArray<Uint8Array>>>;
  /** Serve only the newest `tail` chunks, as the engine does. */
  readonly honorTail?: boolean;
  /** The engine state a standalone service reports after its start call returns. */
  readonly stateAfterStart?: Readonly<Record<string, unknown>>;
  readonly hangLogsUnlessFollowFalse?: boolean;
  readonly hangLogs?: boolean;
  readonly failLogs?: boolean;
  readonly dieLogs?: boolean;
  readonly onLogs?: () => void;
  readonly abortOnHealthcheck?: AbortController;
  /** What every container was created with. */
  readonly env?: ReadonlyArray<string>;
  readonly extraLabels?: Readonly<Record<string, string>>;
}) => {
  const requests: string[] = [];
  const containers = new Set<string>();
  const running = new Set<string>();
  const observedRunning = new Set<string>();
  let exitedDbInspects = 0;
  const failedStartNames = new Set(options.failedStarts ?? []);
  const record = (request: EngineHttpRequest) => requests.push(`${request.method} ${request.path}`);
  const api: PodmanApiClient = {
    info: Effect.succeed({ host: { arch: "x64" }, version: { Version: "6.0.0" } }),
    ping: Effect.succeed(undefined),
    request: (request) => {
      if (request.method === "POST" && request.path.endsWith("/wait")) {
        record(request);
        return options.completionExitCode === undefined
          ? Effect.never
          : Effect.succeed({ status: 200, body: String(options.completionExitCode) });
      }
      return Effect.sync(() => {
        record(request);
        if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
          return { status: 200, body: "[]" };
        }
        const containerMatch = request.path.match(/^\/containers\/([^/?]+)(?:\/json|\/start|\/stop)?/u);
        const name = containerMatch?.[1]?.replace(/^id-/u, "");
        const labels = name?.endsWith("-db")
          ? containerOwnershipLabels(dependentPlan(), dbName)
          : containerOwnershipLabels(standalonePlan(), webName);
        if (request.method === "GET" && request.path.startsWith("/networks/")) {
          const name = decodeURIComponent(request.path.slice("/networks/".length));
          return { status: 200, body: JSON.stringify(ownedNetworkInspection(standalonePlan(), name)) };
        }
        if (request.method === "GET" && request.path.endsWith("/json") && name !== undefined) {
          if (name.endsWith("-db") && running.has(name) && options.completionExitCode !== undefined) {
            if (observedRunning.has(name)) {
              const restartCount =
                options.completionRestartCounts?.[
                  Math.min(exitedDbInspects, options.completionRestartCounts.length - 1)
                ];
              exitedDbInspects += 1;
              return {
                status: 200,
                body: JSON.stringify({
                  Id: `id-${name}`,
                  Config: { Labels: { ...labels, ...options.extraLabels }, Env: options.env ?? [] },
                  ...(restartCount === undefined ? {} : { RestartCount: restartCount }),
                  State: {
                    Running: false,
                    Status: "exited",
                    ExitCode: options.completionExitCode,
                    StartedAt: "2026-10-09T00:00:00Z",
                  },
                }),
              };
            }
            observedRunning.add(name);
          }
          if (options.stateAfterStart !== undefined && running.has(name) && !name.endsWith("-db")) {
            return {
              status: 200,
              body: JSON.stringify({
                Id: `id-${name}`,
                Config: { Labels: { ...labels, ...options.extraLabels }, Env: options.env ?? [] },
                State: { StartedAt: "2026-10-09T00:00:00Z", ...options.stateAfterStart },
              }),
            };
          }
          return containers.has(name)
            ? {
                status: 200,
                body: JSON.stringify({
                  Id: `id-${name}`,
                  Config: { Labels: { ...labels, ...options.extraLabels }, Env: options.env ?? [] },
                  State: { Running: running.has(name) },
                }),
              }
            : { status: 404, body: "{}" };
        }
        if (request.method === "POST" && request.path.startsWith("/containers/create?name=")) {
          if (options.createStatus !== undefined) return { status: options.createStatus, body: "{}" };
          const created = request.path.slice("/containers/create?name=".length);
          containers.add(created);
          return { status: 201, body: JSON.stringify({ Id: `id-${created}` }) };
        }
        if (request.method === "POST" && request.path.endsWith("/start") && name !== undefined) {
          if (failedStartNames.has(name)) {
            return { status: 500, body: options.startFailureBody ?? '{"message":"synthetic start failure"}' };
          }
          running.add(name);
          return { status: 204, body: "" };
        }
        if (request.method === "POST" && request.path.endsWith("/exec")) {
          return { status: 201, body: '{"Id":"health-exec"}' };
        }
        if (request.method === "GET" && request.path === "/exec/health-exec/json") {
          options.abortOnHealthcheck?.abort();
          return { status: 200, body: JSON.stringify({ ExitCode: options.healthExitCode ?? 1 }) };
        }
        if (request.method === "DELETE" && name !== undefined) {
          containers.delete(name);
          running.delete(name);
        }
        return { status: 204, body: "" };
      });
    },
    stream: (request) => {
      record(request);
      const isLogs = /\/logs(?:\?|$)/u.test(request.path);
      if (!isLogs) return Stream.empty;
      options.onLogs?.();
      if (options.dieLogs === true) return Stream.die("boom");
      if (options.failLogs === true) {
        return Stream.fail(
          new ProviderInternalError({
            providerId: "podman",
            operation: "logs",
            message: "logs unavailable",
            remediation:
              "Re-run the command after checking `podman` logs for the `logs` failure; if it persists, report the error with that operation name.",
          }),
        );
      }
      const query = logsQuery(request.path);
      if (options.hangLogs === true) return Stream.never;
      if (options.hangLogsUnlessFollowFalse === true && query.get("follow") !== "false") {
        return Stream.never;
      }
      const containerMatch = request.path.match(/^\/containers\/([^/?]+)\/logs/u);
      const name = containerMatch?.[1]?.replace(/^id-/u, "") ?? "";
      const chunks = options.logsFor?.[name] ?? [];
      const tail = Number(query.get("tail"));
      return Stream.fromIterable(options.honorTail === true ? chunks.slice(-tail) : chunks);
    },
  };
  installSupervisedExecFixture(api);
  return { api, requests };
};

const flipBringUp = (plan: AppPlan, api: PodmanApiClient) =>
  Effect.runPromise(bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api) }).pipe(Effect.flip));

const expectServiceStartError = (error: unknown): ServiceStartError => {
  expect(error).toBeInstanceOf(ServiceStartError);
  if (!(error instanceof ServiceStartError)) {
    throw new Error("expected ServiceStartError");
  }
  return error;
};

describe("bringUp start-failure log tail", () => {
  test("preserves dependency data version evidence through provider redaction even when the display cap drops the line", async () => {
    const shutdown = Array.from({ length: 60 }, (_, index) => `shutdown step ${index}`);
    const original = dependentPlan();
    const plan = makeAppPlanFixture({
      ...original,
      services: {
        [dbName]: servicePlan(dbName, {
          dataVersion: { label: "MariaDB", target: PortablePath.make("/var/lib/mysql"), refusals: [] },
        }),
        [webName]: servicePlan(webName, {
          dependsOn: [{ service: dbName, condition: "service_completed_successfully", required: true }],
        }),
      },
      primaryService: original.primaryService,
    });
    const { api, requests } = makeApi({
      completionExitCode: 1,
      completionRestartCounts: [2],
      logsFor: {
        [serviceContainerName(plan, "db")]: [
          rawConsole("lando-data-version-refused data=11.4 image=10.11: MariaDB cannot open the data."),
          ...shutdown.map(rawConsole),
        ],
      },
    });
    const raw = await Effect.runPromise(
      bringUp(plan, { api, ctx, startFailureRemediation: () => "Repair the provider." }).pipe(Effect.flip),
    );
    const error = expectServiceStartError(
      redactProviderError(expectServiceStartError(raw), createRedactor("secrets")),
    );
    expect(error.service).toBe("web");
    expect(error.details).toMatchObject({ dependencyExit: { restartCount: 2, exitCode: 1 } });
    expect(error.logTail).toMatchObject({ service: "db", truncated: true, exitCode: 1 });
    expect(error.logTail?.lines.join("\n")).not.toContain("lando-data-version-refused");
    expect(error.logTail?.lines.at(-1)).toBe("shutdown step 59");
    expect(error.dataVersion).toEqual({
      direction: "downgrade",
      evidence: "guard",
      dataVersion: "11.4",
      imageVersion: "10.11",
    });
    expect(error.remediation).toContain("lando db:export dump.sql.gz --service db");
    expect(error.remediation).not.toContain("lando storage:reset");
    expect(error.remediation).toContain("lando logs -s db");
    const request = requests.find((entry) => entry.includes("/logs?"));
    expect(logsQuery(request ?? "").get("since")).toBe("1791504000");
    expect(error.remediation).not.toContain("Repair the provider");
  });

  test("omits data-version evidence when the exit's restart count changed before confirmation", async () => {
    const original = dependentPlan();
    const plan = makeAppPlanFixture({
      ...original,
      services: {
        [dbName]: servicePlan(dbName, {
          dataVersion: { label: "MariaDB", target: PortablePath.make("/var/lib/mysql"), refusals: [] },
        }),
        [webName]: servicePlan(webName, {
          dependsOn: [{ service: dbName, condition: "service_completed_successfully", required: true }],
        }),
      },
      primaryService: original.primaryService,
    });
    const { api } = makeApi({
      completionExitCode: 1,
      completionRestartCounts: [1, 2],
      logsFor: {
        [serviceContainerName(plan, "db")]: [
          rawConsole("lando-data-version-refused data=11.4 image=10.11: MariaDB cannot open the data."),
        ],
      },
    });
    const error = expectServiceStartError(await flipBringUp(plan, api));
    expect(error.service).toBe("web");
    expect(error.details).toMatchObject({ dependencyExit: { restartCount: 1, exitCode: 1 } });
    expect(error.logTail).toMatchObject({ service: "db", exitCode: 1 });
    expect(error.dataVersion).toBeUndefined();
    expect(error.remediation).not.toContain("lando db:export");
  });

  test.each([
    { label: "the exit reports a count and the current observation omits it", counts: [1, undefined] },
    { label: "the exit omits a count and the current observation reports it", counts: [undefined, 1] },
  ] as const)("omits data-version evidence when $label", async ({ counts }) => {
    const original = dependentPlan();
    const plan = makeAppPlanFixture({
      ...original,
      services: {
        [dbName]: servicePlan(dbName, {
          dataVersion: {
            label: "MariaDB",
            target: PortablePath.make("/var/lib/mysql"),
            refusals: [],
          },
        }),
        [webName]: servicePlan(webName, {
          dependsOn: [{ service: dbName, condition: "service_completed_successfully", required: true }],
        }),
      },
      primaryService: original.primaryService,
    });
    const { api } = makeApi({
      completionExitCode: 1,
      completionRestartCounts: counts,
      logsFor: {
        [serviceContainerName(plan, "db")]: [
          rawConsole("lando-data-version-refused data=11.4 image=10.11: MariaDB cannot open the data."),
        ],
      },
    });
    const error = expectServiceStartError(await flipBringUp(plan, api));
    expect(error.service).toBe("web");
    expect(error.logTail).toMatchObject({ service: "db", exitCode: 1 });
    expect(error.dataVersion).toBeUndefined();
  });

  test("reads an exited dependency's whole last run so its error line survives later info lines", async () => {
    const refusal = '{"context":{"level":"info"},"level":50,"msg":"migration refused"}';
    const cleanup = Array.from({ length: 60 }, (_, index) => `{"level":30,"msg":"cleanup step ${index}"}`);
    const original = dependentPlan();
    const plan = makeAppPlanFixture({
      ...original,
      services: {
        [dbName]: servicePlan(dbName),
        [webName]: servicePlan(webName, {
          dependsOn: [{ service: dbName, condition: "service_completed_successfully", required: true }],
        }),
      },
      primaryService: original.primaryService,
    });
    const { api, requests } = makeApi({
      completionExitCode: 1,
      honorTail: true,
      logsFor: { [serviceContainerName(plan, "db")]: [refusal, ...cleanup].map(rawConsole) },
    });

    const error = expectServiceStartError(await flipBringUp(plan, api));

    const query = logsQuery(requests.find((entry) => entry.includes("/logs?")) ?? "");
    expect(query.get("since")).toBe("1791504000");
    expect(query.get("tail")).toBe("200");
    expect(error.logTail).toMatchObject({ service: "db", truncated: true, exitCode: 1 });
    expect(error.logTail?.lines).toContain(refusal);
    expect(error.logTail?.lines.at(-1)).toBe(cleanup.at(-1));
  });

  test.each([
    {
      state: { Running: false, Status: "exited", ExitCode: 1 },
      since: "1791504000",
      tail: "200",
    },
    {
      state: { Running: false, Status: "exited", ExitCode: 1, StartedAt: undefined },
      since: null,
      tail: "50",
    },
  ])(
    "bounds a failed service's capture to its last run only when its start time is known ($tail lines)",
    async ({ state, since, tail }) => {
      const refusal = '{"context":{"level":"info"},"level":50,"msg":"migration refused"}';
      const cleanup = Array.from({ length: 60 }, (_, index) => `{"level":30,"msg":"cleanup step ${index}"}`);
      const plan = standalonePlan();
      const web = serviceContainerName(plan, "web");
      const { api, requests } = makeApi({
        stateAfterStart: state,
        honorTail: true,
        logsFor: { [web]: [refusal, ...cleanup].map(rawConsole) },
      });

      const error = expectServiceStartError(await flipBringUp(plan, api));

      expect(error.message).toContain("did not reach running state");
      const query = logsQuery(requests.find((entry) => entry.includes("/logs?")) ?? "");
      expect(query.get("since")).toBe(since);
      expect(query.get("tail")).toBe(tail);
      expect(error.logTail?.lines.includes(refusal)).toBe(since !== null);
      expect(error.logTail?.lines.at(-1)).toBe(cleanup.at(-1));
    },
  );

  test("a service that exits before it is seen running reports its exit and keeps its container", async () => {
    const plan = standalonePlan();
    const { api, requests } = makeApi({
      stateAfterStart: { Running: false, Status: "exited", ExitCode: 42 },
      logsFor: { [serviceContainerName(plan, "web")]: [rawConsole("missing document root")] },
    });

    const error = expectServiceStartError(await flipBringUp(plan, api));

    expect(error).toMatchObject({
      service: "web",
      operation: "bringUp.start",
      details: { startFailure: { status: "exited", exitCode: 42 } },
      logTail: { service: "web", lines: ["missing document root"], exitCode: 42 },
    });
    expect(requests.filter((request) => request.startsWith("DELETE /containers/"))).toEqual([]);
  });

  test.each([
    {
      name: "a data-version refusal and its advice",
      overrides: {
        dataVersion: {
          label: "MongoDB",
          target: PortablePath.make("/data/db"),
          refusals: [
            {
              pattern: "Invalid featureCompatibilityVersion",
              direction: "incompatible" as const,
              hint: "Raise the compatibility version first.",
            },
          ],
        },
      },
      line: "UPGRADE PROBLEM: Invalid featureCompatibilityVersion document",
      startFailure: { dataVersionHint: "Raise the compatibility version first." },
      dataVersion: { direction: "incompatible", evidence: "server" } as const,
    },
    {
      name: "a rejected login whose password is a word in the rejection",
      overrides: {
        connection: {
          family: "mssql" as const,
          port: PortNumber.make(1433),
          creds: { user: "sa", database: "app", password: "Login" },
        },
      },
      line: "2026-10-09 00:00:00.00 Logon       Login failed for user 'sa'. Reason: Password did not match that for the login provided.",
      startFailure: { databaseClient: "rejected" },
      dataVersion: undefined,
    },
    {
      name: "inotify watch exhaustion",
      overrides: {},
      line: "Error: ENOSPC: System limit for number of file watchers reached",
      startFailure: { watchLimitExhausted: true },
      dataVersion: undefined,
    },
  ])(
    "a stopped command's failure carries $name through provider redaction",
    async ({ overrides, line, startFailure, dataVersion }) => {
      const plan = { ...standalonePlan(), services: { [webName]: servicePlan(webName, overrides) } };
      const { api } = makeApi({
        stateAfterStart: { Running: false, Status: "exited", ExitCode: 42 },
        logsFor: { [serviceContainerName(plan, "web")]: [rawConsole(line)] },
      });

      const redactor = createRedactor("secrets", { values: ["Login"] });
      const error = expectServiceStartError(
        redactProviderError(expectServiceStartError(await flipBringUp(plan, api)), redactor),
      );

      expect(error.details).toMatchObject({
        startFailure: { status: "exited", exitCode: 42, ...startFailure },
      });
      expect(error.dataVersion).toEqual(dataVersion);
    },
  );

  test("omits listener authority when a completed-successfully dependency gate fails", async () => {
    // Given
    const original = dependentPlan();
    const plan = {
      ...original,
      services: {
        db: servicePlan(dbName, { listenerAuthority: authority("dependency advice") }),
        web: servicePlan(webName, {
          listenerAuthority: authority("consumer advice"),
          dependsOn: [{ service: dbName, condition: "service_completed_successfully", required: true }],
        }),
      },
    };
    const { api } = makeApi({ completionExitCode: 3 });
    // When
    const error = expectServiceStartError(await flipBringUp(plan, api));
    // Then
    expect(error.service).toBe("web");
    expect(error.message).toContain("db:completed");
    expect(error.remediation).toBe(dependencyRemediation);
  });

  test("omits service listener authority on its own create failure", async () => {
    // Given
    const original = standalonePlan();
    const plan = {
      ...original,
      services: {
        web: servicePlan(webName, { listenerAuthority: authority("--port 5432") }),
      },
    };
    const { api } = makeApi({ createStatus: 500 });
    // When
    const error = expectServiceStartError(await flipBringUp(plan, api));
    // Then
    expect(error.operation).toBe("bringUp.create");
    expect(error.remediation).toBe(APPLY_REMEDIATION);
  });
  test.each(["podman", "docker", "lando"])(
    "%s healthy gate without observation uses only the dependency's redacted authority",
    async (providerId) => {
      // Given distinct dependency and consumer authorities, with a secret in the dependency's setting.
      const original = dependentPlan();
      const plan = {
        ...original,
        services: Object.fromEntries(
          Object.entries(original.services).map(([name, service]) => [
            name,
            {
              ...service,
              listenerAuthority: authority(name === "db" ? "--token dependency-secret" : "consumer-only"),
            },
          ]),
        ),
      };
      const redactor = createRedactor("secrets", { values: ["dependency-secret"] });
      const { api, requests } = makeApi({ healthExitCode: 1 });

      // When the shared provider bring-up cannot satisfy db:healthy.
      const error = expectServiceStartError(
        await Effect.runPromise(
          bringUp(plan, { api, ctx: { ...ctx, providerId, redactor } }).pipe(Effect.flip),
        ),
      );

      // Then the blocked consumer is identified but only the dependency's advice is appended.
      expect(error.service).toBe("web");
      expect(error.listener).toBeUndefined();
      expect(error.remediation).toBe(
        `Pass \`--token [redacted]\` to postgres in your command or entrypoint; Lando sets the listener from port: only in its own launcher.\n${dependencyRemediation}`,
      );
      expect(JSON.stringify(error)).not.toContain("dependency-secret");
      expect(requests.some((request) => request.endsWith(`${serviceContainerName(plan, "web")}/start`))).toBe(
        false,
      );
    },
  );

  test("does not substitute consumer authority when a blocked dependency has none", async () => {
    // Given a healthy-gated consumer with advice and a dependency without advice.
    const original = dependentPlan();
    const plan = {
      ...original,
      services: Object.fromEntries(
        Object.entries(original.services).map(([name, service]) => [
          name,
          name === "web" ? { ...service, listenerAuthority: authority("consumer-only") } : service,
        ]),
      ),
    };
    const { api } = makeApi({ healthExitCode: 1 });

    // When the dependency fails health.
    const error = expectServiceStartError(await flipBringUp(plan, api));

    // Then the original remediation is unchanged.
    expect(error.remediation).toBe(dependencyRemediation);
  });

  test("preserves provider-specific remediation without authority on direct start failure", async () => {
    // Given an authored launcher and a provider-specific diagnostic.
    const original = standalonePlan();
    const plan = {
      ...original,
      services: Object.fromEntries(
        Object.entries(original.services).map(([name, service]) => [
          name,
          { ...service, listenerAuthority: authority("--port 5432") },
        ]),
      ),
    };
    const { api } = makeApi({ failedStarts: [serviceContainerName(plan, "web")] });

    // When the runtime rejects start.
    const error = expectServiceStartError(
      await Effect.runPromise(
        bringUp(plan, { api, ctx, startFailureRemediation: () => "Repair the provider." }).pipe(Effect.flip),
      ),
    );

    // Then provider advice is preserved without unrelated listener advice.
    expect(error.remediation).toBe("Repair the provider.");
  });

  test("captures whole lines from split multiplexed writes on a failed service", async () => {
    const plan = standalonePlan();
    const web = serviceContainerName(plan, "web");
    const { api } = makeApi({
      failedStarts: [web],
      logsFor: {
        [web]: [
          consoleFrame(1, "2026-10-10T00:00:00Z DATABASE_PASS"),
          consoleFrame(2, "2026-10-10T00:00:01Z err-"),
          consoleFrame(1, "2026-10-10T00:00:02Z WORD=hunter2 failed\n"),
          consoleFrame(2, "2026-10-10T00:00:03Z partial\n"),
          consoleFrame(1, "2026-10-10T00:00:04Z final partial"),
        ],
      },
    });
    const error = await flipBringUp(plan, api);
    expect(expectServiceStartError(error).logTail?.lines).toEqual([
      "DATABASE_PASSWORD=[redacted] failed",
      "err-partial",
      "final partial",
    ]);
  });

  test("attaches a redacted tail and retains the failed container when start returns HTTP 500", async () => {
    const plan = standalonePlan();
    const web = serviceContainerName(plan, "web");
    const { api, requests } = makeApi({
      failedStarts: [web],
      logsFor: { [web]: [rawConsole("DATABASE_PASSWORD=hunter2 ready")] },
    });

    const error = await flipBringUp(plan, api);

    expect(error).toMatchObject({ _tag: "ServiceStartError", service: "web" });
    expect(expectServiceStartError(error).logTail).toEqual({
      service: "web",
      lines: ["DATABASE_PASSWORD=[redacted] ready"],
      truncated: false,
    });
    expect(
      requests.some((request) => request.includes("/logs?") && logsQuery(request).get("follow") === "false"),
    ).toBe(true);
    expect(
      requests.some((request) => request.includes("/logs?") && logsQuery(request).get("tail") === "50"),
    ).toBe(true);
    // Diagnostic capture only — no compensation teardown.
    expect(requests.filter((request) => request.endsWith("/stop"))).toEqual([]);
    expect(requests.filter((request) => request.startsWith("DELETE /containers/"))).toEqual([]);
  });

  test("retains a pinned-port refusal after log enrichment and provider redaction", async () => {
    const base = standalonePlan();
    const web = serviceContainerName(base, webName);
    const plan: AppPlan = makeAppPlanFixture({
      ...base,
      services: {
        [webName]: servicePlan(webName, {
          endpoints: [
            {
              kind: "published",
              protocol: "tcp",
              port: 80,
              primary: true,
              publication: { bindAddress: "127.0.0.1", hostPort: 80 },
            },
          ],
        }),
      },
      primaryService: base.primaryService,
    });
    const { api } = makeApi({
      failedStarts: [web],
      startFailureBody: JSON.stringify({
        message: "listen tcp 127.0.0.1:80: bind: permission denied; APP_SECRET=port-canary",
      }),
      logsFor: { [web]: [rawConsole("startup output")] },
    });

    const error = expectServiceStartError(
      redactProviderError(expectServiceStartError(await flipBringUp(plan, api)), createRedactor("secrets")),
    );

    expect(error).toMatchObject({
      publishRefusal: { reason: "permission-denied", hostPorts: [80] },
      logTail: { lines: ["startup output"] },
    });
    expect(error.message).toContain("APP_SECRET=[redacted]");
    expect(error.message).not.toContain("port-canary");
  });

  test("omits an empty tail from create and start HTTP failures", async () => {
    const plan = standalonePlan();
    const web = serviceContainerName(plan, "web");
    const { api } = makeApi({ failedStarts: [web], logsFor: { [web]: [] } });

    const error = await flipBringUp(plan, api);

    expect(error).toMatchObject({ _tag: "ServiceStartError", service: "web" });
    expect(expectServiceStartError(error).logTail).toBeUndefined();
  });

  test("keeps the original error when log capture fails", async () => {
    const plan = standalonePlan();
    const web = serviceContainerName(plan, "web");
    const { api, requests } = makeApi({ failedStarts: [web], failLogs: true });

    const error = await flipBringUp(plan, api);

    expect(error).toMatchObject({
      _tag: "ServiceStartError",
      service: "web",
      operation: "bringUp.start",
    });
    expect(error.message).toContain("container start failed");
    expect(expectServiceStartError(error).logTail).toBeUndefined();
    expect(requests.filter((request) => request.startsWith("DELETE /containers/"))).toEqual([]);
  });

  test("keeps the original error when log capture times out", async () => {
    const plan = standalonePlan();
    const web = serviceContainerName(plan, "web");
    const { api, requests } = makeApi({ failedStarts: [web], hangLogs: true });

    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api) }).pipe(Effect.flip),
        );
        yield* TestClock.adjust(Duration.seconds(5));
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(error).toMatchObject({
      _tag: "ServiceStartError",
      service: "web",
      operation: "bringUp.start",
    });
    expect(expectServiceStartError(error).logTail).toBeUndefined();
    expect(requests.filter((request) => request.startsWith("DELETE /containers/"))).toEqual([]);
  });

  test("does not hang capturing a running but unhealthy dependency", async () => {
    const plan = dependentPlan();
    const db = serviceContainerName(plan, "db");
    const { api, requests } = makeApi({
      healthExitCode: 1,
      hangLogsUnlessFollowFalse: true,
      logsFor: { [db]: [rawConsole("database not accepting connections")] },
    });

    const error = await flipBringUp(plan, api);

    expect(error).toMatchObject({ _tag: "ServiceStartError", service: "web" });
    expect(expectServiceStartError(error).logTail).toEqual({
      service: "db",
      lines: ["database not accepting connections"],
      truncated: false,
      exitCode: 1,
    });
    const logRequest = requests.find((request) => request.includes(`${db}/logs?`));
    expect(logRequest).toBeDefined();
    expect(logsQuery(logRequest ?? "").get("follow")).toBe("false");
    expect(logsQuery(logRequest ?? "").get("tail")).toBe("50");
    expect(logsQuery(logRequest ?? "").has("since")).toBe(false);
    expect(requests.some((request) => request.includes("/web/logs?"))).toBe(false);
    expect(requests.filter((request) => request.startsWith("DELETE /containers/"))).toEqual([]);
  }, 2000);

  test("keeps whole newest lines after one omission marker, and the head of an over-long line", async () => {
    const plan = standalonePlan();
    const web = serviceContainerName(plan, "web");
    const bodies = Array.from(
      { length: 50 },
      (_, index) => `line-${String(index).padStart(2, "0")} ${"x".repeat(152)}`,
    );
    const { api } = makeApi({
      failedStarts: [web],
      logsFor: { [web]: bodies.map((body) => rawConsole(body)) },
    });

    const many = expectServiceStartError(await flipBringUp(plan, api)).logTail;
    const kept = many?.lines.slice(1) ?? [];
    expect(many?.truncated).toBe(true);
    expect(many?.lines[0]).toBe(`[lando omitted ${50 - kept.length} lines]`);
    expect(kept).toEqual(bodies.slice(-kept.length));
    expect(many?.lines.join("\n").length).toBeLessThanOrEqual(4000);

    const fatal = `FATAL ${"y".repeat(5000)}`;
    const { api: fatalApi } = makeApi({
      failedStarts: [web],
      logsFor: { [web]: [rawConsole("line-00 ready"), rawConsole(fatal)] },
    });
    const hugeLast = expectServiceStartError(await flipBringUp(plan, fatalApi)).logTail;
    expect(hugeLast?.truncated).toBe(true);
    expect(hugeLast?.lines).toEqual(["line-00 ready", `${fatal.slice(0, 1000)}${LOG_LINE_TRUNCATED_MARKER}`]);
  });

  test("keeps the head of a single line over the per-line cap", async () => {
    const plan = standalonePlan();
    const web = serviceContainerName(plan, "web");
    const line = "z".repeat(5000);
    const { api } = makeApi({
      failedStarts: [web],
      logsFor: { [web]: [rawConsole(line)] },
    });

    const tail = expectServiceStartError(await flipBringUp(plan, api)).logTail;
    expect(tail?.truncated).toBe(true);
    expect(tail?.lines).toEqual([`${"z".repeat(1000)}${LOG_LINE_TRUNCATED_MARKER}`]);
  });

  test("keeps the original error and retains containers when log capture defects", async () => {
    const plan = standalonePlan();
    const web = serviceContainerName(plan, "web");
    const { api, requests } = makeApi({ failedStarts: [web], dieLogs: true });

    const exit = await Effect.runPromiseExit(
      bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api) }),
    );
    if (Exit.isSuccess(exit)) throw new Error("Expected start failure");
    const { error, kind, additionalErrors } = failureOutcomeFromCause(exit.cause);
    expect(kind).toBe("typed");
    expect(additionalErrors).toEqual([{ role: "cleanup", error: "Start log capture defect." }]);

    expect(error).toBeInstanceOf(ServiceStartError);
    expect(error).toMatchObject({
      _tag: "ServiceStartError",
      service: "web",
      operation: "bringUp.start",
    });
    expect(expectServiceStartError(error).message).toContain("container start failed");
    expect(expectServiceStartError(error).logTail).toBeUndefined();
    expect(requests.filter((request) => request.startsWith("DELETE /containers/"))).toEqual([]);
  });

  test("redacts exact secrets before cutting an over-long line", async () => {
    const plan = standalonePlan();
    const web = serviceContainerName(plan, "web");
    const secret = "opaque-log-tail-canary";
    const { api } = makeApi({
      failedStarts: [web],
      logsFor: { [web]: [rawConsole(`${secret}${"x".repeat(3995)}`)] },
    });

    const error = await Effect.runPromise(
      bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api) }).pipe(
        Effect.provideService(StartFailureLogRedactor, () =>
          Effect.succeed(createRedactor("secrets", { values: [secret] })),
        ),
        Effect.flip,
      ),
    );

    const tail = expectServiceStartError(error).logTail;
    expect(tail?.truncated).toBe(true);
    expect(tail?.lines).toEqual([`[redacted]${"x".repeat(990)}${LOG_LINE_TRUNCATED_MARKER}`]);
  });

  test("masks the secrets a container was created with, which this start never resolved", async () => {
    // Given a container kept from an earlier start: only its own label and environment know its secrets.
    const plan = standalonePlan();
    const web = serviceContainerName(plan, "web");
    const { api } = makeApi({
      failedStarts: [web],
      env: ["SALUTE=walnut-harp", "API_TOKEN=otter-lamp", "NODE_ENV=production"],
      extraLabels: { "dev.lando.redacted-env": '["SALUTE"]' },
      logsFor: { [web]: [rawConsole("walnut-harp"), rawConsole("otter-lamp"), rawConsole("production")] },
    });

    const error = expectServiceStartError(await flipBringUp(plan, api));

    expect(error.logTail?.lines).toEqual(["[redacted]", "[redacted]", "production"]);
  });

  test.each([
    {
      name: "a multi-line secret printed with CRLF",
      value: "cedar-one\ncedar-two",
      printed: ["cedar-one\r", "cedar-two\r"],
    },
    {
      name: "a multi-line secret stored and printed with CRLF",
      value: "cedar-one\r\ncedar-two",
      printed: ["cedar-one\r", "cedar-two\r"],
    },
    { name: "a base64-encoded secret", value: "walnut-harp-2203", printed: [btoa("walnut-harp-2203")] },
    { name: "a secret too short to replace in place", value: "4821", printed: ["pin 4821"] },
  ])("the tail hides $name", async ({ value, printed }) => {
    const plan = standalonePlan();
    const web = serviceContainerName(plan, "web");
    const { api } = makeApi({
      failedStarts: [web],
      env: [`SALUTE=${value}`],
      extraLabels: { "dev.lando.redacted-env": '["SALUTE"]' },
      logsFor: { [web]: printed.map(rawConsole) },
    });

    const error = expectServiceStartError(await flipBringUp(plan, api));

    const shown = error.logTail?.lines.join("\n") ?? "";
    expect(shown).toContain("[redacted]");
    for (const line of printed) expect(shown).not.toContain(line.trim());
  });

  test("a committed literal is masked as a whole token, a secret's value everywhere", async () => {
    const service = servicePlan(webName, { environment: { API_TOKEN: "drupal" } });
    const plan = makeExecutableAppPlanFixture({
      ...standalonePlan(),
      services: { [webName]: service },
      committedLiteralDigests: [sha256Hex("drupal")],
    });
    const web = serviceContainerName(plan, "web");
    const lines = ["/app/web/drupal-core/x.php", "token drupal"];
    const tailFor = async (options: Pick<Parameters<typeof makeApi>[0], "env" | "extraLabels">) => {
      const { api } = makeApi({ failedStarts: [web], logsFor: { [web]: lines.map(rawConsole) }, ...options });
      return expectServiceStartError(await flipBringUp(plan, api)).logTail?.lines;
    };

    expect(await tailFor({ env: ["API_TOKEN=drupal"] })).toEqual([lines[0] ?? "", "token [redacted]"]);
    expect(
      await tailFor({
        env: ["API_TOKEN=drupal", "SALUTE=drupal"],
        extraLabels: { "dev.lando.redacted-env": '["SALUTE"]' },
      }),
    ).toEqual(["/app/web/[redacted]-core/x.php", "token [redacted]"]);
  });

  // Each way the operation's own secrets reach the capture.
  const operations: Readonly<
    Record<string, (secret: string, plan: AppPlan, api: PodmanApiClient) => Effect.Effect<unknown, unknown>>
  > = {
    "supplied by the engine": (secret, plan, api) =>
      bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api) }).pipe(
        Effect.provideService(StartFailureLogRedactor, (own) =>
          Effect.succeed(
            createStandaloneRedactor("secrets", {
              redactionTokens: [secret],
              authoritativeTokens: own.authoritativeTokens,
              wholeTokenValues: ["drupal", ...own.wholeTokenValues],
            }),
          ),
        ),
      ),
    "from the provider's environment": (secret, plan, api) =>
      bringUp(plan, {
        api,
        ctx: { ...ctx, env: { OPERATION_TOKEN: secret } },
        ...supervisedExecFixtureOptions(api),
      }),
    "registered in the provider's context": (secret, plan, api) =>
      Effect.gen(function* () {
        const redaction = makeRedactionService();
        yield* redaction.registerValues([secret]);
        const live = yield* runtimeDiagnosticContext(ctx).pipe(
          Effect.provideService(RedactionService, redaction),
        );
        return yield* bringUp(plan, { api, ctx: live, ...supervisedExecFixtureOptions(api) });
      }),
  };
  const signedUrl =
    "https://deploy-user:hunter-pass@files.test/omega?X-Amz-Signature=abc123def456&part=omega-7731";

  test.each(
    Object.entries(operations).flatMap(([source, start]) =>
      [
        { holds: "a committed literal", operation: "alpha-drupal-omega-7731", own: "walnut-harp" },
        {
          holds: "a committed literal between delimiters",
          operation: "alpha!drupal!omega-7731",
          own: "walnut-harp",
        },
        { holds: "the container's secret", operation: "alpha-walnut-omega-7731", own: "walnut" },
        { holds: "userinfo and a signed query", operation: signedUrl, own: "walnut-harp" },
        {
          holds: "only part of the container's secret",
          operation: "walnut7",
          own: "alpha-walnut7-omega-7731",
        },
      ].map((secrets) => ({ source, start, ...secrets })),
    ),
  )(
    "no fragment is left of an operation secret $source that holds $holds",
    async ({ start, operation, own }) => {
      const plan = makeExecutableAppPlanFixture({
        ...standalonePlan(),
        services: { [webName]: servicePlan(webName, { environment: { API_TOKEN: "drupal" } }) },
        committedLiteralDigests: [sha256Hex("drupal")],
      });
      const web = serviceContainerName(plan, "web");
      const { api } = makeApi({
        failedStarts: [web],
        env: ["API_TOKEN=drupal", `SALUTE=${own}`],
        extraLabels: { "dev.lando.redacted-env": '["SALUTE"]' },
        logsFor: {
          [web]: [
            `first ${operation} end`,
            `then ${own} end`,
            "token drupal",
            "/app/web/drupal-core/x.php",
          ].map(rawConsole),
        },
      });

      const error = expectServiceStartError(
        await Effect.runPromise(start(operation, plan, api).pipe(Effect.flip)),
      );

      expect(error.logTail?.lines).toEqual([
        "first [redacted] end",
        "then [redacted] end",
        "token [redacted]",
        "/app/web/drupal-core/x.php",
      ]);
    },
  );

  test.each([
    ["label is not a list of names", { "dev.lando.redacted-env": "not a list of names" }],
    // The fake engine answers every file read with an empty archive.
    ["files are all unreadable", { "dev.lando.secret-files": '["/run/secrets/a","/run/secrets/b"]' }],
  ])("omits the tail and adds no other error when a container's %s", async (_label, extraLabels) => {
    const plan = standalonePlan();
    const web = serviceContainerName(plan, "web");
    const { api } = makeApi({
      failedStarts: [web],
      extraLabels,
      logsFor: { [web]: [rawConsole("walnut-harp")] },
    });

    const exit = await Effect.runPromiseExit(
      bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api) }),
    );
    if (Exit.isSuccess(exit)) throw new Error("Expected start failure");
    const { error, additionalErrors } = failureOutcomeFromCause(exit.cause);

    expect(additionalErrors ?? []).toEqual([]);
    expect(error).toMatchObject({ service: "web", operation: "bringUp.start" });
    expect(expectServiceStartError(error).logTail).toBeUndefined();
  });

  test("keeps at most 50 entries, markers included, and survives provider redaction unchanged", async () => {
    const plan = standalonePlan();
    const web = serviceContainerName(plan, "web");
    const bodies = Array.from({ length: 100 }, (_, index) => `line-${index}`);
    const { api } = makeApi({ failedStarts: [web], logsFor: { [web]: bodies.map(rawConsole) } });

    const error = expectServiceStartError(await flipBringUp(plan, api));

    expect(error.logTail?.lines).toEqual(["[lando omitted 51 lines]", ...bodies.slice(-49)]);
    expect(error.logTail?.truncated).toBe(true);
    const redacted = expectServiceStartError(redactProviderError(error, createRedactor("secrets")));
    expect(redacted.logTail).toEqual(error.logTail);
  });

  test("preserves the start error and retains containers when redaction defects", async () => {
    const plan = standalonePlan();
    const web = serviceContainerName(plan, "web");
    const { api, requests } = makeApi({
      failedStarts: [web],
      logsFor: { [web]: [rawConsole("unredacted output")] },
    });
    const redactor = {
      ...createRedactor("secrets"),
      redactString: (): string => {
        throw new Error("synthetic redactor defect");
      },
    };

    const exit = await Effect.runPromiseExit(
      bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api) }).pipe(
        Effect.provideService(StartFailureLogRedactor, () => Effect.succeed(redactor)),
      ),
    );
    if (Exit.isSuccess(exit)) throw new Error("Expected start failure");
    const { error, kind, additionalErrors } = failureOutcomeFromCause(exit.cause);
    expect(kind).toBe("typed");
    expect(additionalErrors).toEqual([{ role: "cleanup", error: "Start log capture defect." }]);

    expect(error).toMatchObject({ _tag: "ServiceStartError", service: "web", operation: "bringUp.start" });
    expect(expectServiceStartError(error).logTail).toBeUndefined();
    expect(requests.filter((request) => request.startsWith("DELETE /containers/"))).toEqual([]);
  });

  test("skips capture when start is aborted before the blocked-gate tail", async () => {
    const plan = dependentPlan();
    const controller = new AbortController();
    const { api, requests } = makeApi({
      healthExitCode: 1,
      abortOnHealthcheck: controller,
      logsFor: { [serviceContainerName(plan, "db")]: [rawConsole("should not capture")] },
    });

    const exit = await Effect.runPromise(
      bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api), signal: controller.signal }).pipe(
        Effect.exit,
      ),
    );

    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(requests.some((request) => request.includes("/logs?"))).toBe(false);
    expect(requests.filter((request) => request.startsWith("DELETE /containers/"))).toEqual([]);
  });

  test.each([500, 204])(
    "keeps interruption primary when stop HTTP %d leaves the completion job running",
    async (status) => {
      const base = dependentPlan();
      const plan = {
        ...base,
        services: {
          [dbName]: servicePlan(dbName),
          [webName]: servicePlan(webName, {
            dependsOn: [
              { service: dbName, condition: "service_completed_successfully" as const, required: true },
            ],
          }),
        },
      };
      const { api, requests } = makeApi({});
      const controller = new AbortController();
      const exit = await Effect.runPromise(
        Effect.gen(function* () {
          const waiting = yield* Deferred.make<void>();
          const runtime = {
            ...api,
            request: (request: EngineHttpRequest) => {
              if (request.path.endsWith("/wait"))
                return Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never));
              if (request.path === `/containers/id-${serviceContainerName(plan, dbName)}/stop`)
                return Effect.succeed({ status, body: "" });
              return api.request?.(request) ?? Effect.die("Fixture has no request handler");
            },
          };
          const fiber = yield* Effect.forkChild(
            bringUp(plan, {
              api: runtime,
              ctx,
              ...supervisedExecFixtureOptions(api),
              signal: controller.signal,
            }),
          );
          yield* Deferred.await(waiting);
          controller.abort();
          return yield* Fiber.await(fiber);
        }),
      );
      if (!Exit.isFailure(exit)) throw new Error("Expected interrupted bring-up");
      expect(
        exit.cause.reasons.map((reason) => [
          reason._tag,
          Cause.reasonAnnotations(reason).mapUnsafe.get(FailureRoleAnnotation.key),
        ]),
      ).toEqual([
        ["Interrupt", undefined],
        ["Fail", "cleanup"],
      ]);
      expect(requests.filter((request) => request.startsWith("DELETE /containers/"))).toEqual([]);
    },
    2000,
  );

  test.each([
    ["a finite grace", 60, 90],
    ["an unlimited grace", -1, 40],
    ["an inspection that never answers", undefined, 45],
  ] as const)(
    "an interrupted completion job with %s gives up on a stop the engine never answers",
    async (_name, stopTimeout, limit) => {
      const base = dependentPlan();
      const plan = {
        ...base,
        services: {
          [dbName]: servicePlan(dbName),
          [webName]: servicePlan(webName, {
            dependsOn: [
              { service: dbName, condition: "service_completed_successfully" as const, required: true },
            ],
          }),
        },
      };
      const { api, requests } = makeApi({});
      const job = `/containers/id-${serviceContainerName(plan, dbName)}`;
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const waiting = yield* Deferred.make<void>();
          const controller = new AbortController();
          let interrupted = false;
          const runtime = {
            ...api,
            request: (request: EngineHttpRequest) => {
              if (request.path.endsWith("/wait"))
                return Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never));
              if (request.path === `${job}/stop`) return Effect.never;
              if (interrupted && request.path === `${job}/json`)
                return stopTimeout === undefined
                  ? Effect.never
                  : Effect.succeed({
                      status: 200,
                      body: JSON.stringify({
                        State: { Status: "running", Running: true },
                        Config: { StopTimeout: stopTimeout },
                      }),
                    });
              return api.request?.(request) ?? Effect.die("Fixture has no request handler");
            },
          };
          const fiber = yield* Effect.forkChild(
            bringUp(plan, {
              api: runtime,
              ctx,
              ...supervisedExecFixtureOptions(api),
              signal: controller.signal,
            }),
          );
          yield* Deferred.await(waiting);
          interrupted = true;
          controller.abort();
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));
          yield* TestClock.adjust(Duration.seconds(limit - 1));
          const early = fiber.pollUnsafe();
          yield* TestClock.adjust("1 second");
          // One more bounded look at the container, which hangs too when no inspection answers.
          if (stopTimeout === undefined) yield* TestClock.adjust("5 seconds");
          return { early, exit: yield* Fiber.await(fiber) };
        }).pipe(Effect.provide(TestClock.layer())),
      );
      expect(result.early).toBeUndefined();
      if (!Exit.isFailure(result.exit)) throw new Error("Expected the interrupted bring-up to end");
      expect(result.exit.cause.reasons.map((reason) => reason._tag)).toEqual(["Interrupt", "Fail"]);
      expect(requests.filter((request) => request.startsWith("DELETE /containers/"))).toEqual([]);
    },
  );

  test("retains containers when interrupted during a blocked-gate log capture", async () => {
    const plan = dependentPlan();
    const started = await Effect.runPromise(Deferred.make<void>());
    const { api, requests } = makeApi({
      healthExitCode: 1,
      hangLogs: true,
      onLogs: () => {
        Effect.runSync(Deferred.succeed(started, undefined));
      },
    });

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api) }),
        );
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }),
    );

    expect(Exit.match(exit, { onFailure: Cause.hasInterruptsOnly, onSuccess: () => false })).toBe(true);
    expect(requests.some((request) => request.includes("/logs?"))).toBe(true);
    expect(requests.filter((request) => request.startsWith("DELETE /containers/"))).toEqual([]);
  });
});
