import { expect, test } from "bun:test";
import { ServiceNotFoundError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { Cause, Effect, Option } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { stopApp, stopAppForTarget } from "../../src/operations/stop.ts";
import { applied, container, desired, leftoverHarness, strangers } from "./leftover-support.ts";

const select = (names: string[]) => ({ services: names.map((name) => ServiceName.make(name)) });
const cliStop = (names: string[]) => withResolvedCwd(applied.root, stopApp(select(names)));

const callers = [
  { caller: "the CLI", stop: cliStop },
  {
    caller: "a library handle",
    stop: (names: string[]) =>
      stopAppForTarget(select(names), {
        plan: desired,
        root: desired.root,
        app: { kind: "user", id: desired.id, root: desired.root },
      }),
  },
];

const runStop = async (
  observed: ReadonlyArray<ServiceRuntimeInfo>,
  names: string[],
  stop: (typeof callers)[number]["stop"] = cliStop,
) => {
  const stopped: string[] = [];
  let statusReads = 0;
  const harness = leftoverHarness(observed, {
    providerOverrides: {
      getStatus: Effect.sync(() => ({
        state: ++statusReads === 1 ? ("running" as const) : ("idle" as const),
      })),
    },
    onStop: ({ service }) => {
      stopped.push(service);
    },
  });
  const exit = await Effect.runPromiseExit(stop(names).pipe(Effect.provide(harness.layer)));
  return { exit, stopped, listed: harness.listed, statusReads };
};

test.each(callers)(
  "stop --service stops a running leftover and keeps the rest for $caller",
  async ({ stop }) => {
    const { exit, stopped, statusReads } = await runStop(
      [
        container("web", { status: "running" }),
        container("worker", { status: "running" }),
        container("cron", { status: "running" }),
        ...strangers,
      ],
      ["worker"],
      stop,
    );

    expect(exit).toMatchObject({
      _tag: "Success",
      value: {
        outcome: "stopped",
        servicesStopped: ["worker"],
        servicesKeptRunning: ["cron", "web"],
        containers: [{ service: "worker", containerId: "cid-worker", action: "stopped" }],
      },
    });
    expect(stopped).toEqual(["worker"]);
    expect(statusReads).toBe(1);
  },
);

test.each(callers)(
  "stop --service reports an exited leftover as already stopped for $caller",
  async ({ stop }) => {
    const { exit, stopped } = await runStop(
      [container("web", { status: "running" }), container("worker")],
      ["worker"],
      stop,
    );

    expect(exit).toMatchObject({
      _tag: "Success",
      value: {
        outcome: "unchanged",
        servicesStopped: [],
        containers: [{ service: "worker", containerId: "cid-worker", action: "already-stopped" }],
      },
    });
    expect(stopped).toEqual([]);
  },
);

test("stop --service takes a leftover down before the recorded services named with it", async () => {
  const { exit, stopped } = await runStop(
    [container("web", { status: "running" }), container("worker", { status: "running" })],
    ["web", "worker"],
  );

  expect(exit).toMatchObject({ _tag: "Success", value: { outcome: "stopped" } });
  expect(stopped).toEqual(["worker", "web"]);
});

test.each(["nope", ...strangers.map(({ service }) => String(service))])(
  "stop --service refuses %s, which has no container of this app, before stopping anything",
  async (name) => {
    const { exit, stopped } = await runStop(
      [container("web", { status: "running" }), container("worker", { status: "running" }), ...strangers],
      ["web", "worker", name],
    );

    expect(stopped).toEqual([]);
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
    expect(error).toBeInstanceOf(ServiceNotFoundError);
    expect(error).toMatchObject({
      service: name,
      details: { available: ["web", "worker"] },
      remediation: "Choose one of: web, worker.",
    });
  },
);

test("stop --service for a recorded service gains no extra container listing", async () => {
  const { exit, listed } = await runStop([container("web", { status: "running" })], ["web"]);

  expect(exit._tag).toBe("Success");
  expect(listed).toHaveLength(1);
});
