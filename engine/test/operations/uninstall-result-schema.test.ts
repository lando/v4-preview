import { expect, test } from "bun:test";
import { Schema } from "effect";
import { type PurgeEngineReport, UninstallResultSchema } from "../../src/operations/uninstall.ts";

const step = { id: "resource", label: "resource", target: "/resource", destructive: true, detail: "remove" };
const result = { dryRun: false, refused: false, mode: "purge", failed: false };

test.each([
  { status: "skipped", outcome: "failed", error: "failure" },
  { status: "skipped", outcome: "completed" },
  { status: "user-owned", outcome: "completed" },
  { status: "manual", outcome: "skipped" },
  { status: "owned", outcome: "completed", error: "failure" },
  { status: "owned", outcome: "manual", error: "failure" },
  { status: "owned", outcome: "failed" },
  { status: "owned", error: "failure" },
])("uninstall result rejects contradictory step %j", (fields) => {
  expect(
    Schema.decodeUnknownOption(UninstallResultSchema)({ ...result, steps: [{ ...step, ...fields }] })._tag,
  ).toBe("None");
});

const engines: ReadonlyArray<PurgeEngineReport> = [
  {
    provider: "docker",
    endpoint: "unix:///var/run/docker.sock",
    scope: "data-root" as const,
    inspection: {
      status: "reachable" as const,
      counts: { container: 2, network: 1, volume: 0, image: 3 },
    },
    outsideScope: 4,
    result: {
      action: "swept" as const,
      removed: ["container one"],
      retained: ["volume kept"],
      failed: [],
    },
  },
  {
    provider: "podman",
    endpoint: "unix:///run/user/1000/podman.sock",
    scope: "data-root" as const,
    inspection: { status: "skipped" as const, reason: "no engine answered", probeAnswered: true },
    result: { action: "none" as const, removed: [], retained: [], failed: [] },
  },
  {
    provider: "lando",
    placement: "linux-runtime" as const,
    endpoint: "unix:///run/user/1000/lando-runtime/podman.sock",
    inspection: {
      status: "inspected" as const,
      counts: { container: 0, pod: 0, volume: 1, network: 1, image: 0 },
    },
    scope: "private-storage" as const,
    result: {
      action: "reset" as const,
      removed: ["container gone"],
      retained: [],
      failed: [],
    },
  },
  {
    provider: "lando",
    placement: "created-machine" as const,
    endpoint: "\\\\.\\pipe\\podman-lando",
    inspection: { status: "uninspected" as const, reason: "the managed machine is stopped" },
    scope: "private-storage" as const,
    result: {
      action: "removed-with-machine" as const,
      removed: ["machine lando"],
      retained: [],
      failed: [],
    },
  },
];

test.each([
  { state: "dry run", fields: { dryRun: true } },
  { state: "refused", fields: { refused: true } },
  { state: "failed", fields: { failed: true } },
  { state: "completed", fields: {} },
])("uninstall result decodes engines for a $state result", ({ fields }) => {
  const decoded = Schema.decodeUnknownSync(UninstallResultSchema)({
    ...result,
    ...fields,
    steps: [{ ...step, status: "owned", outcome: "completed" }],
    engines,
  });
  expect(decoded.engines).toEqual(engines);
});
