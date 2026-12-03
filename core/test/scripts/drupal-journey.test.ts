import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  DRUPAL_114_JOURNEY_STEP_IDS,
  DRUPAL_115_JOURNEY_STEP_IDS,
  DRUPAL_JOURNEY_CORE_114,
  DRUPAL_JOURNEY_CORE_115,
  DRUPAL_JOURNEY_DRUSH_13,
  DRUPAL_JOURNEY_DRUSH_15,
  type DrupalJourneyClassification,
  type DrupalJourneyStep,
  type DrupalJourneyStepResult,
  buildDrupalJourneyPlan,
  classifyDrupalJourney,
  classifyDrupalJourneyContent,
  drupalJourneyAppName,
} from "../../../scripts/drupal-journey.ts";

const BINARY = "/tmp/lando-binary";
const MODULE_PATH = resolve(import.meta.dirname, "../../../scripts/drupal-journey.ts");

const expected114Plan = (name: string): readonly DrupalJourneyStep[] => [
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
    id: "pin-core",
    argv: [
      BINARY,
      "composer",
      "require",
      `drupal/core-recommended:${DRUPAL_JOURNEY_CORE_114}`,
      "--with-all-dependencies",
      "--no-interaction",
    ],
  },
  {
    id: "remove-drush",
    argv: [BINARY, "composer", "remove", "drush/drush", "--no-interaction"],
  },
  {
    id: "drush-absent",
    argv: [BINARY, "exec", "appserver", "--", "test", "!", "-e", "/app/vendor/bin/drush"],
  },
  { id: "dr-without-drush", argv: [BINARY, "dr", "--version"] },
  {
    id: "require-drush",
    argv: [
      BINARY,
      "composer",
      "require",
      `drush/drush:${DRUPAL_JOURNEY_DRUSH_13}`,
      "--with-all-dependencies",
      "--no-interaction",
    ],
  },
  {
    id: "drush-bin",
    argv: [BINARY, "exec", "appserver", "--", "test", "-x", "/app/vendor/bin/drush"],
  },
  { id: "drush-version", argv: [BINARY, "drush", "--version"] },
  {
    id: "site-install",
    argv: [BINARY, "drush", "si", "minimal", `--db-url=mysql://lando:lando@database/${name}`, "-y"],
  },
  { id: "drush-uri", argv: [BINARY, "drush", "status", "--field=uri"] },
  { id: "destroy", argv: [BINARY, "destroy", "-y"] },
];

const expected115Plan = (name: string): readonly DrupalJourneyStep[] => [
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
    id: "composer-stability",
    argv: [BINARY, "composer", "config", "minimum-stability", "beta"],
  },
  {
    id: "site-install",
    argv: [BINARY, "drush", "si", "minimal", `--db-url=mysql://lando:lando@database/${name}`, "-y"],
  },
  {
    id: "pin-drush-15",
    argv: [
      BINARY,
      "composer",
      "require",
      `drupal/core-recommended:${DRUPAL_JOURNEY_CORE_115}`,
      `drush/drush:${DRUPAL_JOURNEY_DRUSH_15}@dev`,
      "--with-all-dependencies",
      "--no-interaction",
    ],
  },
  { id: "dr-drush-commands", argv: [BINARY, "dr", "list"] },
  { id: "destroy", argv: [BINARY, "destroy", "-y"] },
];

const passing114Steps = (): readonly DrupalJourneyStepResult[] =>
  DRUPAL_114_JOURNEY_STEP_IDS.map((id) => ({
    id,
    exitCode: 0,
    stdout:
      id === "info" || id === "drush-uri"
        ? "https://example.lndo.site"
        : id === "drush-version"
          ? "Drush Commandline Tool 13.8.1"
          : "",
    stderr: "",
  }));

const passing115Steps = (): readonly DrupalJourneyStepResult[] =>
  DRUPAL_115_JOURNEY_STEP_IDS.map((id) => ({
    id,
    exitCode: 0,
    stdout: id === "info" ? "https://example.lndo.site" : id === "dr-drush-commands" ? "updatedb" : "",
    stderr: "",
  }));

describe("drupal journey plan", () => {
  test("buildDrupalJourneyPlan defaults to the 11.4 smoke with dr then Drush 13.8.1", () => {
    // Given: a binary and no name override.
    // When: buildDrupalJourneyPlan is called.
    const plan = buildDrupalJourneyPlan({ binary: BINARY });
    expect(plan).toEqual(expected114Plan("drupal-journey"));
    expect(plan.some((step) => step.argv.includes(`drush/drush:${DRUPAL_JOURNEY_DRUSH_13}`))).toBe(true);
    expect(plan.some((step) => step.argv.includes("dr"))).toBe(true);
  });

  test("buildDrupalJourneyPlan honors custom name in 11.4 init and site-install argv", () => {
    // Given: a binary and a custom app name distinct from the default.
    // When: buildDrupalJourneyPlan is called with that name.
    // Then: init --name and the MariaDB --db-url use that name.
    const name = "site-alpha";
    const plan = buildDrupalJourneyPlan({ binary: BINARY, name });
    expect(plan).toEqual(expected114Plan(name));
    expect(plan[0]?.argv).toContain(name);
    expect(plan.find((step) => step.id === "site-install")?.argv).toContain(
      `--db-url=mysql://lando:lando@database/${name}`,
    );
  });

  test("buildDrupalJourneyPlan 11.5 smoke installs with Drush 13 then pins Drupal 11.5 and Drush 15", () => {
    // Given: the 11.5 variant.
    // When: buildDrupalJourneyPlan is called.
    // Then: Drush 13 si runs before the 11.5/Drush 15 pin, then lando dr list.
    const plan = buildDrupalJourneyPlan({ binary: BINARY, variant: "11.5" });
    expect(plan).toEqual(expected115Plan("drupal-journey-115"));
    expect(drupalJourneyAppName({ variant: "11.5" })).toBe("drupal-journey-115");
    const installIndex = plan.findIndex((step) => step.id === "site-install");
    const pinIndex = plan.findIndex((step) => step.id === "pin-drush-15");
    expect(installIndex).toBeGreaterThan(-1);
    expect(pinIndex).toBeGreaterThan(installIndex);
    expect(plan[installIndex]?.argv).not.toContain("dr");
  });
});

describe("drupal journey classification", () => {
  test("classify passes when all 11.4 steps exit 0 and info stdout contains https://example.lndo.site", () => {
    // When: classifyDrupalJourney is called.
    // Then: the classification is passed with exitCode 0.
    const classification: DrupalJourneyClassification = classifyDrupalJourney(passing114Steps());
    expect(classification).toEqual({ outcome: "passed", exitCode: 0 });
  });

  test("classify fails when any step has non-zero exit even if others pass", () => {
    // Given: a passing journey except start exits 1.
    // When: classifyDrupalJourney is called.
    // Then: the classification is failed with exitCode 1.
    const steps = passing114Steps().map((step) => (step.id === "start" ? { ...step, exitCode: 1 } : step));
    expect(classifyDrupalJourney(steps)).toMatchObject({ outcome: "failed", exitCode: 1 });
  });

  test("classify fails when info stdout has no URL", () => {
    // Given: a passing journey except info stdout has no http(s) URL.
    // When: classifyDrupalJourney is called.
    // Then: the classification is failed with exitCode 1.
    const steps = passing114Steps().map((step) =>
      step.id === "info" ? { ...step, stdout: "appserver is running" } : step,
    );
    expect(classifyDrupalJourney(steps)).toMatchObject({ outcome: "failed", exitCode: 1 });
  });

  test("classify fails when composer-json step missing", () => {
    // Given: a passing journey with the composer-json step removed.
    // When: classifyDrupalJourney is called.
    // Then: the classification is failed with exitCode 1.
    const steps = passing114Steps().filter((step) => step.id !== "composer-json");
    expect(classifyDrupalJourney(steps)).toMatchObject({ outcome: "failed", exitCode: 1 });
  });

  test("classify fails when destroy exit non-zero", () => {
    // Given: a passing journey except destroy exits 2.
    // When: classifyDrupalJourney is called.
    // Then: the classification is failed with exitCode 1.
    const steps = passing114Steps().map((step) => (step.id === "destroy" ? { ...step, exitCode: 2 } : step));
    expect(classifyDrupalJourney(steps)).toMatchObject({ outcome: "failed", exitCode: 1 });
  });

  test("content classify requires Drush 13.8.1 on the 11.4 path", () => {
    // Given: 11.4 steps whose drush --version output omits 13.8.1.
    const steps = passing114Steps().map((step) =>
      step.id === "drush-version" ? { ...step, stdout: "Drush Commandline Tool 13.6.0" } : step,
    );
    expect(classifyDrupalJourneyContent(steps, "11.4")).toMatchObject({
      outcome: "failed",
      reason: "Drush 13.8.1 was not reported.",
    });
    expect(classifyDrupalJourneyContent(passing114Steps(), "11.4")).toEqual({
      outcome: "passed",
      exitCode: 0,
    });
  });

  test("content classify requires Drush URI to match the app URL on the 11.4 path", () => {
    // Given: 11.4 steps whose drush status --field=uri differs from info.
    const steps = passing114Steps().map((step) =>
      step.id === "drush-uri" ? { ...step, stdout: "https://other.lndo.site" } : step,
    );
    expect(classifyDrupalJourneyContent(steps, "11.4")).toMatchObject({
      outcome: "failed",
      reason: "Drush URI did not match the app URL.",
    });
    const httpThenHttps = passing114Steps().map((step) =>
      step.id === "info" ? { ...step, stdout: "http://example.lndo.site\nhttps://example.lndo.site" } : step,
    );
    expect(classifyDrupalJourneyContent(httpThenHttps, "11.4")).toEqual({
      outcome: "passed",
      exitCode: 0,
    });
  });

  test("content classify requires Drush commands through lando dr on the 11.5 path", () => {
    // Given: 11.5 steps whose lando dr list output omits updatedb.
    const steps = passing115Steps().map((step) =>
      step.id === "dr-drush-commands" ? { ...step, stdout: "install" } : step,
    );
    expect(classifyDrupalJourneyContent(steps, "11.5")).toMatchObject({
      outcome: "failed",
      reason: "lando dr did not list Drush commands.",
    });
    expect(classifyDrupalJourneyContent(passing115Steps(), "11.5")).toEqual({
      outcome: "passed",
      exitCode: 0,
    });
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
  test("stops after failed init and still writes the JSON report", async () => {
    // Given: a stub binary that fails init and records every invoked command.
    // When: drupal-journey.ts is run against that stub.
    // Then: only init is invoked, the report is written, and classification is failed.
    const dir = await mkdtemp(join(tmpdir(), "drupal-journey-"));
    const trace = join(dir, "trace");
    const stub = join(dir, "lando-stub");
    const report = join(dir, "report.json");
    const appDir = join(dir, "app");
    await writeFile(
      stub,
      `#!/usr/bin/env bash
echo "$1" >> "${trace}"
if [ "$1" = "init" ]; then exit 1; fi
exit 0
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
      expect(await readFile(trace, "utf8")).toBe("init\n");
      const written = JSON.parse(await readFile(report, "utf8")) as {
        readonly classification: DrupalJourneyClassification;
        readonly steps: readonly DrupalJourneyStepResult[];
      };
      expect(written.classification.outcome).toBe("failed");
      expect(written.steps.map((step) => step.id)).toEqual(["init"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runs the 11.5 variant after a passing 11.4 path", async () => {
    // Given: a stub binary that succeeds every command and records each first argv token.
    // When: drupal-journey.ts is run against that stub.
    // Then: both variants run, 11.5 starts after 11.4 destroy, and classification is passed.
    const dir = await mkdtemp(join(tmpdir(), "drupal-journey-"));
    const trace = join(dir, "trace");
    const stub = join(dir, "lando-stub");
    const report = join(dir, "report.json");
    const appDir = join(dir, "app");
    await writeFile(
      stub,
      `#!/usr/bin/env bash
echo "$1" >> "${trace}"
name=
prev=
for arg; do
  if [ "$prev" = "--name" ]; then name=$arg; fi
  prev=$arg
done
if [ "$1" = "init" ] && [ -n "$name" ]; then mkdir -p "$name"; fi
case "$1" in
  info) printf '%s\\n' 'https://example.lndo.site' ;;
  drush)
    case "$2" in
      --version) printf '%s\\n' 'Drush Commandline Tool 13.8.1' ;;
      status) printf '%s\\n' 'https://example.lndo.site' ;;
    esac
    ;;
  dr) printf '%s\\n' 'updatedb' ;;
esac
exit 0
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
      expect(exitCode).toBe(0);
      expect(await readFile(trace, "utf8")).toBe(
        [
          "init",
          "start",
          "info",
          "exec",
          "composer",
          "composer",
          "exec",
          "dr",
          "composer",
          "exec",
          "drush",
          "drush",
          "drush",
          "destroy",
          "init",
          "start",
          "info",
          "exec",
          "composer",
          "drush",
          "composer",
          "dr",
          "destroy",
          "",
        ].join("\n"),
      );
      const written = JSON.parse(await readFile(report, "utf8")) as {
        readonly classification: DrupalJourneyClassification;
        readonly variants: ReadonlyArray<{ readonly id: string }>;
      };
      expect(written.classification.outcome).toBe("passed");
      expect(written.variants.map((entry) => entry.id)).toEqual(["11.4", "11.5"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
