import { expect, test } from "bun:test";
import { RecipeManifest } from "@lando/sdk/schema";
import { Schema } from "effect";
import { assessScratchIsolation, planScratchIsolation } from "./scratch-unit-isolation.ts";

const pins = {
  tree: "a".repeat(40),
  lockSha256: "b".repeat(64),
  bun: "1.5.0",
  image: `localhost/lando-unit-isolation@sha256:${"c".repeat(64)}`,
};
const prepared = {
  ...pins,
  runId: "d".repeat(32),
  runtime: "exclusive-disposable",
  privateRoots: true,
  frozenInstall: true,
  codegen: true,
  hostMounts: false,
  credentials: false,
  network: "offline",
  target: "linux-x64",
} as const;

const planned = () => {
  const plan = planScratchIsolation(pins, prepared);
  if (plan.status === "blocked") throw new Error(plan.reason);
  return plan;
};

test("no provider fallback or recipe without a prepared runtime", () => {
  expect(planScratchIsolation(pins)).toMatchObject({ status: "blocked" });
  for (const patch of [
    { runtime: "ambient" },
    { privateRoots: false },
    { frozenInstall: false },
    { codegen: false },
    { hostMounts: true },
    { credentials: true },
    { network: "shared" },
    { target: "darwin-arm64" },
    { runId: "" },
    { bun: "1.4.1" },
    { tree: "1".repeat(40) },
    { lockSha256: "2".repeat(64) },
    { image: pins.image.replace("c".repeat(64), "d".repeat(64)) },
  ]) {
    const observed = { ...prepared, ...patch } as typeof prepared;
    expect(planScratchIsolation(pins, observed).status).toBe("blocked");
  }
});

test("even matching inputs must use immutable pins", () => {
  for (const patch of [
    { tree: "main" },
    { image: "localhost/lando-unit-isolation:latest" },
    { lockSha256: "" },
    { bun: "latest" },
  ]) {
    expect(planScratchIsolation({ ...pins, ...patch }, { ...prepared, ...patch }).status).toBe("blocked");
  }
});

test("plan uses a local declarative recipe and only the named selection", () => {
  const plan = planned();
  const recipe = Bun.YAML.parse(plan.recipeYaml);
  expect(Schema.decodeUnknownSync(RecipeManifest)(recipe).id).toBe("scratch-isolation");
  expect(recipe).toMatchObject({
    config: {
      agentEnv: { enabled: false },
      router: { enabled: false },
      services: {
        check: {
          type: "compose",
          appMount: false,
          image: pins.image,
          pull_policy: "never",
          working_dir: "/ci/source",
        },
      },
    },
  });
  expect(plan.argv.slice(0, 9)).toEqual([
    "run",
    "--from",
    "./scratch-isolation",
    "--no-mount",
    "--service",
    "check",
    "--",
    "/bin/sh",
    "-ec",
  ]);
  expect(plan.argv[9]).toContain("bun run test:selection unit-isolation");
  expect(plan.argv.slice(-4)).toEqual([pins.tree, pins.lockSha256, pins.bun, plan.marker]);
});

const plan = planned();
const cases = plan.files.map((file) => `<testcase name="example" file="${file}" />`).join("");
const stdout = `${plan.marker}\n<testsuites name="bun test" tests="${plan.files.length}" failures="0" skipped="0">${cases}</testsuites>`;
const observation = { runId: prepared.runId, stdout, exitCode: 0, cleanup: "verified" } as const;

test("a complete advisory observation requires fresh evidence from every selected file, clean exit and independent cleanup", () => {
  expect(assessScratchIsolation(plan, observation)).toMatchObject({
    status: "observation-complete",
    advisory: true,
    provenance: "unverified",
    passed: plan.files.length,
  });
  expect(assessScratchIsolation(plan, { ...observation, exitCode: 7, cleanup: "failed" })).toMatchObject({
    status: "observation-incomplete",
    advisory: true,
    provenance: "unverified",
    exitCode: 7,
    cleanup: "failed",
  });
  for (const patch of [
    { runId: "e".repeat(32) },
    { cleanup: "unknown" },
    { cleanup: "failed" },
    { stdout: stdout.replace(pins.tree, "e".repeat(40)) },
    { stdout: stdout.replace("example", "&#99999999;") },
    { exitCode: null },
    { exitCode: 1 },
    { stdout: "" },
    { stdout: stdout.replace(prepared.runId, "other") },
    { stdout: stdout.slice(0, -1) },
    { stdout: stdout.replace(cases, "") },
    { stdout: stdout.replace(plan.files[0] ?? "", "other.test.ts") },
    { stdout: stdout.replace(" />", "><failure /></testcase>") },
  ] as const) {
    const result = assessScratchIsolation(plan, { ...observation, ...patch });
    expect(result).toMatchObject({ advisory: true, provenance: "unverified" });
    expect(result.status).not.toBe("observation-complete");
  }
});

test("a skipped platform case stays visible alongside the executed cases", () => {
  const mixed = stdout
    .replace(`tests="${plan.files.length}"`, `tests="${plan.files.length + 1}"`)
    .replace('skipped="0"', 'skipped="1"')
    .replace(
      "</testsuites>",
      `<testcase name="Windows only" file="${plan.files[0]}"><skipped /></testcase></testsuites>`,
    );
  const unexpected = mixed.replace(`file="${plan.files[0]}"><skipped`, 'file="other.test.ts"><skipped');
  expect(assessScratchIsolation(plan, { ...observation, stdout: unexpected })).toMatchObject({
    status: "observation-incomplete",
    advisory: true,
    provenance: "unverified",
  });
  expect(assessScratchIsolation(plan, { ...observation, stdout: mixed })).toMatchObject({
    status: "observation-complete",
    advisory: true,
    provenance: "unverified",
    skipped: 1,
    passed: plan.files.length,
  });
});

test("rejects contradictory Bun counters and malformed reports without returning raw XML", () => {
  for (const xml of [
    stdout.replace('failures="0"', 'errors="1" failures="0"'),
    stdout.replace('failures="0"', 'failures="1"'),
    stdout.replace('skipped="0"', 'skipped="1"'),
    stdout.replace(`tests="${plan.files.length}"`, 'tests="0"'),
    stdout.replace(cases, `<testsuite tests="1" failures="0" skipped="0">${cases}</testsuite>`),
    stdout.replace(
      cases,
      `<testsuite file="${plan.files[0]}" tests="${plan.files.length}" failures="0" skipped="0">${cases}</testsuite>`,
    ),
    stdout.replace(" />", "><error>private-output</error></testcase>"),
    stdout.replace(" />", "><failure/><skipped/></testcase>"),
    stdout.replace(cases, `<!--${cases}-->`),
    stdout.replace("example", "private-output &"),
  ]) {
    const result = assessScratchIsolation(plan, { ...observation, stdout: xml });
    expect(result).toMatchObject({
      status: "observation-incomplete",
      reportComplete: false,
      advisory: true,
      provenance: "unverified",
    });
    expect(JSON.stringify(result)).not.toContain("private-output");
  }
});
