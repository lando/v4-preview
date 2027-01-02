import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  type DrupalJourneyClassification,
  type DrupalJourneyStep,
  type DrupalJourneyStepResult,
  buildDrupalJourneyPlan,
  classifyDrupalJourney,
} from "../../../scripts/drupal-journey.ts";

const BINARY = "/tmp/lando-binary";
const MODULE_PATH = resolve(import.meta.dirname, "../../../scripts/drupal-journey.ts");

const expectedPlan = (name: string): readonly DrupalJourneyStep[] => [
  {
    id: "init",
    argv: [BINARY, "init", "--recipe", "drupal", "--name", name, "--yes"],
  },
  { id: "start", argv: [BINARY, "start"] },
  { id: "info", argv: [BINARY, "info"] },
  {
    id: "composer-json",
    argv: [BINARY, "exec", "appserver", "--", "test", "-f", "/app/composer.json"],
  },
  {
    id: "drush-bin",
    argv: [BINARY, "exec", "appserver", "--", "test", "-x", "/app/vendor/bin/drush"],
  },
  { id: "drush-version", argv: [BINARY, "drush", "--version"] },
  { id: "dr-version", argv: [BINARY, "dr", "--version"] },
  {
    id: "site-install",
    argv: [BINARY, "drush", "site:install", "minimal", `--db-url=mysql://lando:lando@database/${name}`, "-y"],
  },
  { id: "drush-uri", argv: [BINARY, "drush", "status", "--field=uri"] },
  { id: "dr-cache-rebuild", argv: [BINARY, "dr", "cache:rebuild"] },
  { id: "destroy", argv: [BINARY, "destroy", "-y"] },
];

const passingSteps = (): readonly DrupalJourneyStepResult[] => [
  { id: "init", exitCode: 0, stdout: "", stderr: "" },
  { id: "start", exitCode: 0, stdout: "", stderr: "" },
  { id: "info", exitCode: 0, stdout: "https://example.lndo.site", stderr: "" },
  { id: "composer-json", exitCode: 0, stdout: "", stderr: "" },
  { id: "drush-bin", exitCode: 0, stdout: "", stderr: "" },
  { id: "drush-version", exitCode: 0, stdout: "", stderr: "" },
  { id: "dr-version", exitCode: 0, stdout: "", stderr: "" },
  { id: "site-install", exitCode: 0, stdout: "", stderr: "" },
  { id: "drush-uri", exitCode: 0, stdout: "https://example.lndo.site\n", stderr: "" },
  { id: "dr-cache-rebuild", exitCode: 0, stdout: "", stderr: "" },
  { id: "destroy", exitCode: 0, stdout: "", stderr: "" },
];

describe("drupal journey plan", () => {
  test("buildDrupalJourneyPlan uses the default name and verifies scaffold outputs after start", () => {
    // Given: a binary and no name override.
    // When: buildDrupalJourneyPlan is called.
    const plan = buildDrupalJourneyPlan({ binary: BINARY });
    expect(plan).toEqual(expectedPlan("drupal-journey"));
  });

  test("buildDrupalJourneyPlan names the app and its database after a custom name", () => {
    // Given: a binary and a custom app name distinct from the default.
    // When: buildDrupalJourneyPlan is called with that name.
    // Then: init and the site install database URL use the custom name.
    const name = "site-alpha";
    const plan = buildDrupalJourneyPlan({ binary: BINARY, name });
    expect(plan).toEqual(expectedPlan(name));
  });
});

describe("drupal journey classification", () => {
  test("classify passes when all steps exit 0 and info stdout contains https://example.lndo.site", () => {
    // When: classifyDrupalJourney is called.
    // Then: the classification is passed with exitCode 0.
    const classification: DrupalJourneyClassification = classifyDrupalJourney(passingSteps());
    expect(classification).toEqual({ outcome: "passed", exitCode: 0 });
  });

  test("reports only the first failed step", () => {
    const steps = passingSteps().map((step) =>
      step.id === "start" || step.id === "destroy" ? { ...step, exitCode: 1 } : step,
    );
    expect(classifyDrupalJourney(steps)).toEqual({
      outcome: "failed",
      exitCode: 1,
      reason: "Step start exited with code 1.",
    });
  });

  test("classify fails when info stdout has no URL", () => {
    // Given: a passing journey except info stdout has no http(s) URL.
    // When: classifyDrupalJourney is called.
    // Then: the classification is failed with exitCode 1.
    const steps = passingSteps().map((step) =>
      step.id === "info" ? { ...step, stdout: "appserver is running" } : step,
    );
    expect(classifyDrupalJourney(steps)).toMatchObject({ outcome: "failed", exitCode: 1 });
  });

  test("reports the count when a successful report omits a middle step", () => {
    const steps = passingSteps().filter((step) => step.id !== "composer-json");
    expect(classifyDrupalJourney(steps)).toMatchObject({ reason: "Expected 11 steps, got 10." });
  });

  test("classify requires the Drush URI to be one of the app URLs lando info lists", () => {
    // Given: lando info lists the routed URLs with fallback ports.
    const withInfo = (drushUri: string) =>
      passingSteps().map((step) => {
        if (step.id === "info") {
          return { ...step, stdout: "Host: http://example.lndo.site:8000, https://example.lndo.site:4443" };
        }
        return step.id === "drush-uri" ? { ...step, stdout: drushUri } : step;
      });
    // Then: another host, or the right host without its port, fails; an exact match passes.
    for (const drushUri of ["https://other.lndo.site:4443", "https://example.lndo.site", ""]) {
      expect(classifyDrupalJourney(withInfo(drushUri))).toMatchObject({
        outcome: "failed",
        reason: "Drush URI did not match the app URL.",
      });
    }
    expect(classifyDrupalJourney(withInfo("https://example.lndo.site:4443\n"))).toEqual({
      outcome: "passed",
      exitCode: 0,
    });
  });

  test("classify fails when destroy exit non-zero", () => {
    // Given: a passing journey except destroy exits 2.
    // When: classifyDrupalJourney is called.
    // Then: the classification is failed with exitCode 1.
    const steps = passingSteps().map((step) => (step.id === "destroy" ? { ...step, exitCode: 2 } : step));
    expect(classifyDrupalJourney(steps)).toMatchObject({ outcome: "failed", exitCode: 1 });
  });
});

describe("drupal journey module source", () => {
  test("does not include advisory-skip or continue-on-error", async () => {
    // Given: the drupal-journey module source on disk.
    // When: the file text is read.
    // Then: it contains neither advisory-skip nor continue-on-error.
    const source = await readFile(MODULE_PATH, "utf8");
    expect(source).not.toContain("advisory-skip");
    expect(source).not.toContain("continue-on-error");
  });
});

describe("drupal journey runner", () => {
  test("does not claim an exit code when the binary could not run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "drupal-journey-"));
    try {
      const report = join(dir, "report.json");
      const proc = Bun.spawn({
        cmd: [
          process.execPath,
          MODULE_PATH,
          "--binary",
          join(dir, "absent"),
          "--report",
          report,
          "--app-dir",
          dir,
        ],
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await proc.exited).toBe(1);
      expect(await new Response(proc.stdout).json()).toEqual({
        report,
        outcome: "failed",
        exitCode: 1,
        reason: "Could not run step init.",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reports the failed start and its exit code without printing command output", async () => {
    const dir = await mkdtemp(join(tmpdir(), "drupal-journey-"));
    const trace = join(dir, "trace");
    const stub = join(dir, "lando-stub");
    const report = join(dir, "report.json");
    const appDir = join(dir, "app");
    await writeFile(
      stub,
      `#!/usr/bin/env bash
echo "$1" >> "${trace}"
if [ "$1" = "init" ]; then exec mkdir drupal-journey; fi
echo "private stdout"
echo "private stderr" >&2
exit 37
`,
    );
    await chmod(stub, 0o755);

    try {
      const proc = Bun.spawn({
        cmd: [process.execPath, MODULE_PATH, "--binary", stub, "--report", report, "--app-dir", appDir],
        stdout: "pipe",
        stderr: "pipe",
        env: process.env,
      });
      const exitCode = await proc.exited;
      expect(exitCode).toBe(1);
      expect(await readFile(trace, "utf8")).toBe("init\nstart\n");
      const written = JSON.parse(await readFile(report, "utf8")) as {
        readonly classification: DrupalJourneyClassification;
        readonly steps: readonly DrupalJourneyStepResult[];
      };
      expect(written.classification).toEqual({
        outcome: "failed",
        exitCode: 1,
        reason: "Step start exited with code 37.",
      });
      expect(await new Response(proc.stdout).json()).toEqual({ report, ...written.classification });
      expect(await new Response(proc.stderr).text()).toBe("");
      expect(written.steps.map((step) => step.id)).toEqual(["init", "start"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
