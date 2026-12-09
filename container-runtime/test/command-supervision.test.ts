import { describe, expect, test } from "bun:test";
import {
  PortablePath,
  ProviderId,
  type ServicePlan,
  ServicePlan as ServicePlanSchema,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import {
  COMMAND_SUPERVISION_EXTENSION_KEY,
  commandSupervisionMode,
  commandSupervisionStop,
  commandSupervisionStopIssue,
  materializeServiceProcess,
  sameServiceCommand,
  serviceProcessIdentity,
  serviceProcessIntent,
} from "../src/command-supervision.ts";
import { CONTAINER_HELPER_SERVICE_RUN_EXECUTABLE, CONTAINER_HELPER_TARGET } from "../src/container-helper.ts";
import { loweringFailure } from "./support/lowering.ts";

const serviceProcessLowering = (
  service: ServicePlan,
  imageEntrypoint: ReadonlyArray<string> | null | undefined,
) =>
  Result.map(serviceProcessIntent(service, "prepared"), (intent) =>
    materializeServiceProcess(intent, imageEntrypoint),
  );

const processIdentity = (service: ServicePlan) =>
  Result.map(serviceProcessIntent(service, "prepared"), serviceProcessIdentity);

const helperBind = {
  type: "bind" as const,
  origin: "integration" as const,
  source: "/helper",
  target: PortablePath.make(CONTAINER_HELPER_TARGET),
  readOnly: true,
  realization: "passthrough" as const,
};

const service = (overrides: Readonly<Record<string, unknown>> = {}): ServicePlan =>
  Schema.decodeUnknownSync(ServicePlanSchema)({
    name: "web",
    type: "node",
    provider: ProviderId.make("lando"),
    artifact: { kind: "ref", ref: "node:22" },
    environment: {},
    mounts: [helperBind],
    endpoints: [],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    metadata: { runtime: 4, resolvedAt: "2026-01-01T00:00:00Z", source: "test" },
    extensions: { [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run" },
    ...overrides,
  });

const wrapper = (signal: number, timeout: number, ...inherited: string[]) => [
  CONTAINER_HELPER_SERVICE_RUN_EXECUTABLE,
  "service-run",
  "--stop-signal",
  String(signal),
  "--stop-timeout",
  String(timeout),
  "--",
  ...inherited,
];

describe("command supervision reader", () => {
  test("reads only the service-run value", () => {
    expect(commandSupervisionMode(service())).toBe("service-run");
    expect(commandSupervisionMode(service({ extensions: {} }))).toBeUndefined();
    expect(
      commandSupervisionMode(service({ extensions: { [COMMAND_SUPERVISION_EXTENSION_KEY]: "other" } })),
    ).toBeUndefined();
  });

  test("never wraps without the helper bind, or without the marker", () => {
    const unbound = service({ mounts: [], command: "node server.mjs" });
    expect(Result.getOrThrow(serviceProcessLowering(unbound, ["docker-entrypoint.sh"]))).toEqual({
      entrypoint: undefined,
      cmd: ["sh", "-c", "node server.mjs"],
    });
    // A bind alone is not a decision.
    const unmarked = service({ extensions: {}, mounts: [helperBind], command: "node server.mjs" });
    expect(Result.getOrThrow(serviceProcessLowering(unmarked, undefined))).toEqual({
      entrypoint: undefined,
      cmd: ["sh", "-c", "node server.mjs"],
    });
    expect(Result.getOrThrow(processIdentity(unmarked))).toEqual({
      command: ["sh", "-c", "node server.mjs"],
      entrypoint: undefined,
      supervision: undefined,
    });
  });
});

describe("service process lowering", () => {
  test("wraps a string command and appends the image entrypoint to the helper argv", () => {
    const lowering = Result.getOrThrow(
      serviceProcessLowering(service({ command: "node server.mjs" }), ["docker-entrypoint.sh"]),
    );
    expect(lowering.entrypoint).toEqual(wrapper(15, 10, "docker-entrypoint.sh"));
    expect(lowering.cmd).toEqual(["sh", "-c", "node server.mjs"]);
    expect(lowering.stop).toEqual({ signal: { number: 15, name: "SIGTERM" }, timeoutSeconds: 10 });
  });

  test("wraps an argv command without prefixing the logical command", () => {
    const lowering = Result.getOrThrow(
      serviceProcessLowering(service({ command: ["npm", "run", "start"] }), undefined),
    );
    expect(lowering.cmd).toEqual(["npm", "run", "start"]);
    expect(lowering.entrypoint).toEqual(wrapper(15, 10));
  });

  test.each([
    ["array", ["tini", "--"], ["tini", "--"]],
    ["single string", "/bin/tool", ["/bin/tool"]],
    ["empty", [], []],
  ] as const)("appends an authored %s entrypoint and ignores the image's", (_label, authored, expected) => {
    const lowering = Result.getOrThrow(
      serviceProcessLowering(service({ command: "node server.mjs", entrypoint: authored }), [
        "image-entrypoint",
      ]),
    );
    expect(lowering.entrypoint).toEqual(wrapper(15, 10, ...expected));
  });

  test.each([
    ["absent", undefined],
    ["null", null],
    ["empty", []],
  ] as const)("leaves no inherited argv when the image entrypoint is %s", (_label, imageEntrypoint) => {
    expect(
      Result.getOrThrow(serviceProcessLowering(service({ command: "true" }), imageEntrypoint)).entrypoint,
    ).toEqual(wrapper(15, 10));
  });

  test("canonicalizes authored stop knobs for the helper and the engine", () => {
    const lowering = Result.getOrThrow(
      serviceProcessLowering(
        service({
          command: "true",
          extensions: {
            [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run",
            compose: { stop_signal: "TERM", stop_grace_period: 30.9 },
          },
        }),
        undefined,
      ),
    );
    expect(lowering.entrypoint).toEqual(wrapper(15, 30));
    expect(lowering.stop).toEqual({ signal: { number: 15, name: "SIGTERM" }, timeoutSeconds: 30 });
    expect(
      Result.getOrThrow(
        commandSupervisionStop(service({ extensions: { compose: { stop_grace_period: 0.4 } } })),
      ),
    ).toEqual({
      signal: { number: 15, name: "SIGTERM" },
      timeoutSeconds: 0,
    });
  });

  test("rejects an authored stop signal a container engine cannot accept", () => {
    const invalid = service({
      command: "true",
      extensions: { [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run", compose: { stop_signal: "BANANA" } },
    });
    expect(loweringFailure(serviceProcessLowering(invalid, undefined))).toMatchObject({
      _tag: "ServiceLoweringError",
      fragment: "supervision",
      field: "stop_signal",
    });
    expect(loweringFailure(processIdentity(invalid)).message).toMatch(/stop signal/u);
    // An unsupervised service keeps the passthrough it has today.
    expect(
      Result.getOrThrow(
        serviceProcessLowering(
          service({
            command: "true",
            extensions: { compose: { stop_signal: "BANANA" } },
            mounts: [],
          }),
          undefined,
        ),
      ).stop,
    ).toBeUndefined();
  });
});

describe("supervised stop settings in a supplied plan", () => {
  test("an invalid unrelated knob does not replace an authored stop signal with the default", () => {
    expect(
      Result.getOrThrow(
        commandSupervisionStop(
          service({ extensions: { compose: { stop_signal: "SIGUSR1", privileged: "sometimes" } } }),
        ),
      ),
    ).toEqual({ signal: { number: 10, name: "SIGUSR1" }, timeoutSeconds: 10 });
  });

  test.each([
    ["stop_signal", { stop_signal: 15 }],
    ["stop_grace_period", { stop_grace_period: "soon" }],
    ["stop_grace_period", { stop_grace_period: -1 }],
  ] as const)("an undecodable stop knob is reported at %s", (field, compose) => {
    expect(commandSupervisionStopIssue(service({ extensions: { compose } }))).toMatchObject({ field });
  });
});

describe("supervision identity", () => {
  test("pins the mode and the stop contract", () => {
    expect(Result.getOrThrow(processIdentity(service({ command: "true" })))).toMatchObject({
      supervision: { mode: "service-run", stopSignal: "SIGTERM", stopTimeout: 10 },
    });
  });

  test("canonicalizes equivalent signal spellings to one identity", () => {
    const withSignal = (stop_signal: string) =>
      Result.getOrThrow(
        processIdentity(
          service({
            command: "true",
            extensions: { [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run", compose: { stop_signal } },
          }),
        ),
      );
    expect(withSignal("TERM")).toEqual(withSignal("SIGTERM"));
    expect(withSignal("SIGUSR1")).not.toEqual(withSignal("SIGTERM"));
  });
});

test("compares commands through the one lowering rule", () => {
  expect(sameServiceCommand("node server.mjs", ["sh", "-c", "node server.mjs"])).toBe(true);
  expect(sameServiceCommand(["npm", "run", "start"], ["npm", "run", "start"])).toBe(true);
  expect(sameServiceCommand("node server.mjs", ["node", "server.mjs"])).toBe(false);
  expect(sameServiceCommand(undefined, [])).toBe(false);
});
