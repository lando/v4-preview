import { expect, test } from "bun:test";
import { ServiceNotReadyError } from "@lando/sdk/errors";
import { AppId, PortablePath } from "@lando/sdk/schema";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { DateTime, Effect, Stream } from "effect";
import { waitForServiceReadiness } from "../../src/operations/service-readiness.ts";
import { failReadiness } from "../../src/operations/service-readiness-error.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import { failureOf, runExitUnderClock, successOf } from "../subsystems/healthcheck/support.ts";
import { plan, web } from "./start-progress-topology-support.ts";

test.each(["user", "global", "scratch"])("%s readiness includes observed listener evidence", async (kind) => {
  const service = {
    ...web,
    endpoints: [{ kind: "internal", protocol: "tcp", port: 6380, primary: true }],
    listenerAuthority: { owner: "launcher", daemon: "Redis", port: 6380, setting: "--port 6380" },
  } as const;
  const plannedApp = {
    ...plan,
    id: AppId.make(kind === "global" ? "global" : kind === "scratch" ? "scratch-demo" : String(plan.id)),
    services: { [web.name]: service },
    extensions: kind === "scratch" ? { "@lando/core/scratch": {} } : {},
  };
  const provider = {
    ...TestRuntimeProvider,
    execStream: () =>
      Stream.make(
        {
          kind: "stdout" as const,
          chunk: new TextEncoder().encode(
            "sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n0: 00000000:18EB 00000000:0000 0A 0:0 0:0 0 0 0 1\n",
          ),
        },
        { exitCode: 1 },
      ),
  };
  const error = await Effect.runPromise(
    Effect.flip(
      failReadiness(
        { plan: plannedApp, service: web.name, provider },
        { reason: "healthcheck-failed", lastStatus: "missing readiness tool" },
      ),
    ),
  );
  expect(error.listener).toMatchObject({
    service: String(web.name),
    port: 6380,
    state: "not-listening",
    listening: [{ address: "0.0.0.0", port: 6379 }],
  });
  expect(error.lastStatus).toBe("missing readiness tool");
  expect(error.message).toContain("no TCP listener observed on 6380; observed ports: 6379");
  expect(error.remediation.split("\n").slice(0, 2)).toEqual([
    "Make web listen on 6380, or set `port: 6379` if that is the port it uses.",
    "Pass `--port 6380` to Redis in your command or entrypoint; Lando sets the listener from port: only in its own launcher.",
  ]);
  expect(error.remediation).toContain(
    kind === "global"
      ? "lando global:logs"
      : kind === "scratch"
        ? "lando scratch:logs scratch-demo -s web"
        : `lando logs -s ${web.name}`,
  );
});

test.each(["not-running", "inspect-failed"] as const)("%s never collects a listener", async (reason) => {
  let calls = 0;
  const provider = {
    ...TestRuntimeProvider,
    execStream: () => {
      calls += 1;
      return Stream.make({ exitCode: 0 });
    },
  };
  const error = await Effect.runPromise(
    Effect.flip(failReadiness({ plan, service: web.name, provider }, { reason })),
  );
  expect(error.listener).toBeUndefined();
  expect(calls).toBe(0);
});

test.each([
  {
    address: "0100007F",
    state: "loopback-only",
    finding: "only loopback TCP bindings observed on 6380",
    action: "Bind it to all interfaces (0.0.0.0) instead of loopback.",
  },
  {
    address: "00000000",
    state: "listening",
    finding: "TCP 6380 is bound, but readiness still failed",
    action: "Check the readiness command; its last output is under lastStatus.",
  },
])("timeout readiness reports $state conservatively", async ({ address, state, finding, action }) => {
  const service = {
    ...web,
    endpoints: [{ kind: "internal", protocol: "tcp", port: 6380, primary: true }],
  } as const;
  const plannedApp = { ...plan, services: { [web.name]: service } };
  const provider = {
    ...TestRuntimeProvider,
    execStream: () =>
      Stream.make(
        {
          kind: "stdout" as const,
          chunk: new TextEncoder().encode(
            `sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n0: ${address}:18EC 00000000:0000 0A 0:0 0:0 0 0 0 1\n`,
          ),
        },
        { exitCode: 0 },
      ),
  };
  const error = await Effect.runPromise(
    Effect.flip(
      failReadiness({ plan: plannedApp, service: web.name, provider }, { reason: "healthcheck-timeout" }),
    ),
  );
  expect(error.listener?.state).toBe(state);
  expect(error.message).toContain(finding);
  expect(error.remediation).toStartWith(action);
});

test("collects listener evidence and logs concurrently without delaying the original failure", async () => {
  const service = {
    ...web,
    endpoints: [{ kind: "internal", protocol: "tcp", port: 6380, primary: true }],
  } as const;
  const plannedApp = { ...plan, services: { [web.name]: service } };
  const provider = {
    ...TestRuntimeProvider,
    execStream: () => Stream.fromEffect(Effect.never),
    logs: () => Stream.fromEffect(Effect.never),
  };
  const timed = await runExitUnderClock(
    failReadiness({ plan: plannedApp, service: web.name, provider }, { reason: "healthcheck-failed" }),
    "4 seconds",
  );
  const error = failureOf(timed.exit);
  expect(timed.elapsedMs).toBe(4000);
  expect(error).toMatchObject({ _tag: "ServiceNotReadyError" });
  if (!(error instanceof ServiceNotReadyError)) throw new TypeError("Expected readiness error");
  expect(error.listener).toBeUndefined();
  expect(error.remediation).toContain("readiness: false disables startup readiness");
});

test.each([
  { kind: "user", logs: "lando logs -s web", retry: "lando start" },
  { kind: "global", logs: "lando global:logs -s web", retry: "lando global:start" },
  { kind: "scratch", logs: "lando scratch:logs scratch-demo -s web", retry: undefined },
])("$kind readiness remediation addresses the owning app", async ({ kind, logs, retry }) => {
  const plannedApp = {
    ...plan,
    id: AppId.make(kind === "global" ? "global" : kind === "scratch" ? "scratch-demo" : String(plan.id)),
    extensions: kind === "scratch" ? { "@lando/core/scratch": { id: "scratch-demo" } } : {},
  };
  const provider = {
    ...TestRuntimeProvider,
    inspect: () =>
      Effect.succeed({
        app: plannedApp.id,
        service: web.name,
        providerId: plan.provider,
        status: "exited" as const,
        publications: { status: "unknown" as const },
        exitCode: 7,
      }),
  };
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan: plannedApp, services: [web.name] }),
    "0 seconds",
  );
  const error = failureOf(timed.exit);
  if (!(error instanceof ServiceNotReadyError)) throw new TypeError("Expected readiness error");
  const remediation = error.remediation;
  expect(remediation).toContain(logs);
  if (retry === undefined) expect(remediation).not.toContain("retry");
  else expect(remediation).toContain(retry);
});

const failedStart = "2026-10-10T00:00:00.000Z";
const startedAt = DateTime.toDate(DateTime.makeUnsafe(failedStart));

test.each([
  { kind: "user", logs: "lando logs -s web", recovery: "lando db:export dump.sql.gz --service web" },
  { kind: "global", logs: "lando global:logs -s web", recovery: "lando global:destroy --volumes" },
  {
    kind: "scratch",
    logs: "lando scratch:logs scratch-demo -s web",
    recovery: "scratch source configuration",
  },
])(
  "$kind readiness classifies a database refusal that the display cap drops",
  async ({ kind, logs, recovery }) => {
    const plannedApp = {
      ...plan,
      id: AppId.make(kind === "global" ? "global" : kind === "scratch" ? "scratch-demo" : String(plan.id)),
      extensions: kind === "scratch" ? { "@lando/core/scratch": { id: "scratch-demo" } } : {},
      services: {
        [web.name]: {
          ...web,
          dataVersion: { label: "MariaDB", target: PortablePath.make("/var/lib/mysql"), refusals: [] },
        },
      },
    };
    const provider = {
      ...TestRuntimeProvider,
      inspect: () =>
        Effect.succeed({
          app: plannedApp.id,
          service: web.name,
          providerId: plan.provider,
          status: "exited" as const,
          publications: { status: "unknown" as const },
          exitCode: 1,
          containerId: "database-container",
          lastStartedAt: startedAt,
        }),
      logs: () =>
        Stream.make(
          {
            service: web.name,
            stream: "stderr" as const,
            line: "lando-data-version-refused data=11.4 image=10.11: MariaDB cannot open the data.",
          },
          ...Array.from({ length: 60 }, (_, index) => ({
            service: web.name,
            stream: "stderr" as const,
            line: `shutdown step ${index}`,
          })),
        ),
    };
    const error = await Effect.runPromise(
      Effect.flip(waitForServiceReadiness({ provider, plan: plannedApp, services: [web.name] })),
    );
    expect(error).toMatchObject({
      _tag: "ServiceNotReadyError",
      dataVersion: { direction: "downgrade", evidence: "guard", dataVersion: "11.4", imageVersion: "10.11" },
    });
    if (!(error instanceof ServiceNotReadyError)) throw new TypeError("Expected readiness error");
    expect(error.logTail?.lines.join("\n")).not.toContain("lando-data-version-refused");
    expect(error.logTail?.lines.at(-1)).toBe("shutdown step 59");
    expect(error.remediation).toContain(recovery);
    expect(error.remediation).toContain(logs);
    expect(error.remediation).not.toContain("Then retry");
  },
);

test("global supervised warnings use global logs", async () => {
  const plannedApp = {
    ...plan,
    id: AppId.make("global"),
    services: {
      [web.name]: { ...web, extensions: { compose: { restart: "always" } } },
    },
  };
  const warnings = makeCommandWarnings();
  const provider = {
    ...TestRuntimeProvider,
    inspect: () =>
      Effect.succeed({
        app: plannedApp.id,
        service: web.name,
        providerId: plan.provider,
        status: "exited" as const,
        publications: { status: "unknown" as const },
        exitCode: 7,
      }),
  };
  const timed = await runExitUnderClock(
    waitForServiceReadiness({
      provider,
      plan: plannedApp,
      services: [web.name],
    }).pipe(Effect.provideService(CommandWarnings, warnings), Effect.provide(Events.layerRuntime)),
    "0 seconds",
  );
  expect(successOf(timed.exit)[0]?.state).toBe("restarting");
  expect(await Effect.runPromise(warnings.list)).toMatchObject([
    { remediation: "Run `lando global:logs -s web`." },
  ]);
});

test.each(["current", "stale", "replaced", "count-missing-current", "count-missing-terminal"] as const)(
  "uses only the failed incarnation's database refusal (%s)",
  async (incarnation) => {
    const plannedApp = {
      ...plan,
      services: {
        [web.name]: {
          ...web,
          dataVersion: {
            label: "MongoDB",
            target: PortablePath.make("/data/db"),
            refusals: [
              {
                pattern: "Invalid featureCompatibilityVersion",
                exitCodes: [62],
                direction: "incompatible" as const,
              },
            ],
          },
        },
      },
    };
    const lines = [
      '{"s":"F","msg":"Wrong mongod version","attr":{"error":"UPGRADE PROBLEM: Invalid featureCompatibilityVersion document"}}',
      ...Array.from({ length: 70 }, (_, index) => `{"msg":"Shutdown step ${index}"}`),
    ];
    let logged = false;
    const provider = {
      ...TestRuntimeProvider,
      inspect: () =>
        Effect.succeed({
          app: plannedApp.id,
          service: web.name,
          providerId: plan.provider,
          status: "exited" as const,
          publications: { status: "unknown" as const },
          exitCode: 62,
          containerId: logged && incarnation === "replaced" ? "replacement" : "failed-container",
          lastStartedAt: startedAt,
          ...(incarnation === "count-missing-current" && !logged ? { restartCount: 1 } : {}),
          ...(incarnation === "count-missing-terminal" && logged ? { restartCount: 1 } : {}),
        }),
      logs: (
        target: Parameters<typeof TestRuntimeProvider.logs>[0],
        options?: Parameters<typeof TestRuntimeProvider.logs>[1],
      ) => {
        expect(options?.since).toBe("1791590400");
        logged = true;
        return Stream.fromIterable(
          lines.slice(-(options?.tail ?? lines.length)).map((line) => ({
            service: target.service ?? web.name,
            stream: "stdout" as const,
            line,
            timestamp:
              incarnation === "stale" && line === lines[0]
                ? DateTime.toDate(DateTime.makeUnsafe("2026-10-09T00:00:00Z"))
                : startedAt,
          })),
        );
      },
    };
    const error = await Effect.runPromise(
      Effect.flip(waitForServiceReadiness({ provider, plan: plannedApp, services: [web.name] })),
    );
    if (!(error instanceof ServiceNotReadyError)) throw new TypeError("Expected readiness error");
    expect(error.dataVersion).toEqual(
      incarnation === "current" ? { direction: "incompatible", evidence: "server" } : undefined,
    );
    const tail = error.logTail?.lines ?? [];
    expect(tail).toHaveLength(50);
    expect(error.logTail?.truncated).toBe(true);
    expect(tail.at(-1)).toBe('{"msg":"Shutdown step 69"}');
    if (incarnation === "stale") {
      expect(tail[0]).toBe("[lando omitted 21 lines]");
      expect(tail.some((line) => line.includes("Wrong mongod version"))).toBe(false);
    } else {
      expect(tail[0]).toBe(lines[0]);
      expect(tail[1]).toBe("[lando omitted 22 lines]");
    }
  },
);

test.each([
  { run: { status: "exited", exitCode: 1 } as const, since: "1791590400", tail: 200 },
  { run: { status: "restarting" } as const, since: undefined, tail: 50 },
])(
  "readiness for a service in state $run.status without a data-version contract reads $tail log lines",
  async ({ run, since, tail }) => {
    const refusal = '{"context":{"level":"info"},"level":50,"msg":"migration refused"}';
    const lines = [
      refusal,
      ...Array.from({ length: 60 }, (_, index) => `{"level":30,"msg":"cleanup step ${index}"}`),
    ];
    const requested: Array<Parameters<typeof TestRuntimeProvider.logs>[1] | undefined> = [];
    const provider = {
      ...TestRuntimeProvider,
      logs: (
        target: Parameters<typeof TestRuntimeProvider.logs>[0],
        options?: Parameters<typeof TestRuntimeProvider.logs>[1],
      ) => {
        requested.push(options);
        return Stream.fromIterable(
          lines.slice(-(options?.tail ?? lines.length)).map((line) => ({
            service: target.service ?? web.name,
            stream: "stdout" as const,
            line,
            timestamp: startedAt,
          })),
        );
      },
    };
    const runtime = {
      app: plan.id,
      service: web.name,
      providerId: plan.provider,
      ...run,
      publications: { status: "unknown" as const },
      containerId: "failed-container",
      lastStartedAt: startedAt,
    };

    const error = await Effect.runPromise(
      Effect.flip(failReadiness({ plan, service: web.name, provider }, { reason: "not-running", runtime })),
    );

    expect(requested).toHaveLength(1);
    expect(requested[0]?.tail).toBe(tail);
    expect(requested[0]?.since).toBe(since);
    expect(error.logTail?.lines.includes(refusal)).toBe(run.status === "exited");
    expect(error.logTail?.lines.at(-1)).toBe(lines.at(-1));
  },
);

test.each(["replaced", "vanished"] as const)(
  "a stopped container's error never shows another container's log lines (%s)",
  async (after) => {
    const provider = {
      ...TestRuntimeProvider,
      logs: (target: Parameters<typeof TestRuntimeProvider.logs>[0]) => {
        const line =
          target.containerId === undefined
            ? "replacement line"
            : target.containerId === "failed-container" && after === "replaced"
              ? "failed line"
              : undefined;
        return line === undefined
          ? Stream.empty
          : Stream.make({ service: target.service, stream: "stderr" as const, line, timestamp: startedAt });
      },
    };
    const error = await Effect.runPromise(
      Effect.flip(
        failReadiness(
          { plan, service: web.name, provider },
          {
            reason: "not-running",
            runtime: {
              app: plan.id,
              service: web.name,
              providerId: plan.provider,
              status: "exited",
              exitCode: 4,
              publications: { status: "unknown" },
              containerId: "failed-container",
              lastStartedAt: startedAt,
            },
          },
        ),
      ),
    );
    expect(error.exitCode).toBe(4);
    expect(error.logTail?.lines).toEqual(after === "replaced" ? ["failed line"] : undefined);
  },
);
