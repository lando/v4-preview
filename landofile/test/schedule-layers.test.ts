import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { loadLandofileLayers } from "../src/service.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";

let root = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-schedule-layers-"));
  await writeFile(
    join(root, ".lando.yml"),
    [
      "name: schedule-layers",
      "services:",
      "  web:",
      "    image: nginx",
      "    schedule:",
      "      - name: heartbeat",
      '        every: "@every 5m"',
      "        run: echo heartbeat",
      "      - name: report",
      '        every: "0 6 * * 1-5"',
      "        run: [node, --version]",
      "        user: node",
      "",
    ].join("\n"),
  );
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const load = () =>
  loadLandofileLayers(root, join(root, ".lando.yml"), {
    ports: makeTestLandofilePorts(root),
    templates: { modules: [] },
    stateStore: makeTestLandofileStateStore(),
  });
const local = (text: string) => writeFile(join(root, ".lando.local.yml"), text);
const schedule = async () =>
  (await Effect.runPromise(load())).document.services?.[ServiceName.make("web")]?.schedule;

test("a local layer changes one job's cadence and keeps the rest of the job", async () => {
  await local('services:\n  web:\n    schedule:\n      - name: report\n        every: "@hourly"\n');
  expect(await schedule()).toEqual([
    { name: "heartbeat", every: "@every 5m", run: "echo heartbeat" },
    { name: "report", every: "@hourly", run: ["node", "--version"], user: "node" },
  ]);
});

test("a reset user moves the job back to the service's own user", async () => {
  await local("services:\n  web:\n    schedule:\n      - name: report\n        user: !reset\n");
  expect(await schedule()).toEqual([
    { name: "heartbeat", every: "@every 5m", run: "echo heartbeat" },
    { name: "report", every: "0 6 * * 1-5", run: ["node", "--version"] },
  ]);
});

test("an invalid merged field is reported at the layer that wrote it", async () => {
  await local('services:\n  web:\n    schedule:\n      - name: report\n        every: "@every 7m"\n');
  const failure = await Effect.runPromise(Effect.flip(load()));
  expect(failure).toMatchObject({
    _tag: "LandofileValidationError",
    issues: [
      {
        path: ["services", "web", "schedule", 1, "every"],
        source: {
          file: join(root, ".lando.local.yml"),
          layer: "local",
          path: ["services", "web", "schedule", 0, "every"],
        },
      },
    ],
  });
});

test("a job name repeated within one layer still fails after the merge", async () => {
  await local(
    [
      "services:",
      "  web:",
      "    schedule:",
      "      - name: report",
      '        every: "@daily"',
      "        run: echo one",
      "      - name: report",
      '        every: "@daily"',
      "        run: echo two",
      "",
    ].join("\n"),
  );
  const failure = await Effect.runPromise(Effect.flip(load()));
  expect(failure).toMatchObject({
    _tag: "LandofileValidationError",
    issues: [{ path: ["services", "web", "schedule"], message: expect.stringContaining('"report"') }],
  });
});

test("a directive on a job name is refused", async () => {
  await local("services:\n  web:\n    schedule:\n      - name: !reset\n");
  const failure = await Effect.runPromise(Effect.flip(load()));
  expect(JSON.stringify(failure)).toContain("keyed-list identity field");
});
