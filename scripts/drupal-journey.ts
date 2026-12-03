#!/usr/bin/env bun
import { resolve } from "node:path";

import {
  type JourneyStep,
  type JourneyStepResult,
  evidenceFor,
  runJourneySteps,
  valueAfter,
  writeAcceptanceReport,
} from "./_acceptance-harness.ts";

const DEFAULT_NAME = "drupal-journey";

export const DRUPAL_JOURNEY_VARIANTS = ["11.4", "11.5"] as const;

export type DrupalJourneyVariant = (typeof DRUPAL_JOURNEY_VARIANTS)[number];

/** Drupal 11.4.14 is the core release that ships `vendor/bin/dr` without Drush 15. */
export const DRUPAL_JOURNEY_CORE_114 = "11.4.14";

/** Stable Drush that still provides a `drush` entrypoint on Drupal 11.4. */
export const DRUPAL_JOURNEY_DRUSH_13 = "13.8.1";

/** First Drupal 11.5 that satisfies Drush 15's `drupal/core: < 11.5` conflict. */
export const DRUPAL_JOURNEY_CORE_115 = "11.5.0-beta1";

/**
 * Pinned Drush 15.x-dev revision. Packagist has no 15.0 tag; this SHA still
 * ships a `drush` shim and conflicts with Drupal core below 11.5.
 */
export const DRUPAL_JOURNEY_DRUSH_15 = "15.x-dev#7ae9ff370832be9c1d28611cf2865995e8c38e8b";

export const DRUPAL_114_JOURNEY_STEP_IDS = [
  "init",
  "start",
  "info",
  "composer-json",
  "pin-core",
  "remove-drush",
  "drush-absent",
  "dr-without-drush",
  "require-drush",
  "drush-bin",
  "drush-version",
  "site-install",
  "drush-uri",
  "destroy",
] as const;

export const DRUPAL_115_JOURNEY_STEP_IDS = [
  "init",
  "start",
  "info",
  "composer-json",
  "composer-stability",
  "site-install",
  "pin-drush-15",
  "dr-drush-commands",
  "destroy",
] as const;

/** Default (11.4) step ids; workflow-performance measures this variant. */
export const DRUPAL_JOURNEY_STEP_IDS = DRUPAL_114_JOURNEY_STEP_IDS;

export type Drupal114JourneyStepId = (typeof DRUPAL_114_JOURNEY_STEP_IDS)[number];

export type Drupal115JourneyStepId = (typeof DRUPAL_115_JOURNEY_STEP_IDS)[number];

export type DrupalJourneyStepId = Drupal114JourneyStepId | Drupal115JourneyStepId;

export type DrupalJourneyStep = JourneyStep<DrupalJourneyStepId>;

export type DrupalJourneyStepResult = JourneyStepResult<DrupalJourneyStepId>;

export type DrupalJourneyClassification =
  | { readonly outcome: "passed"; readonly exitCode: 0 }
  | { readonly outcome: "failed"; readonly exitCode: 1; readonly reason: string };

export type DrupalJourneyPlanOptions = {
  readonly binary: string;
  readonly name?: string;
  readonly variant?: DrupalJourneyVariant;
};

const failed = (reason: string): DrupalJourneyClassification => ({
  outcome: "failed",
  exitCode: 1,
  reason,
});

export const drupalJourneyAppName = (options: {
  readonly name?: string;
  readonly variant?: DrupalJourneyVariant;
}): string => {
  const base = options.name ?? DEFAULT_NAME;
  return (options.variant ?? "11.4") === "11.5" ? `${base}-115` : base;
};

const composerRequire = (binary: string, ...packages: readonly string[]): readonly string[] => [
  binary,
  "composer",
  "require",
  ...packages,
  "--with-all-dependencies",
  "--no-interaction",
];

/**
 * Drush 13 `si` against the recipe MariaDB. `lando dr install` is SQLite-only.
 * `lando:lando` and the app-name database are the bundled mariadb defaults
 * (`user`/`password` `lando`, `database` = app name).
 */
const siteInstall = (binary: string, name: string): DrupalJourneyStep => ({
  id: "site-install",
  argv: [binary, "drush", "si", "minimal", `--db-url=mysql://lando:lando@database/${name}`, "-y"],
});

export const buildDrupalJourneyPlan = (options: DrupalJourneyPlanOptions): readonly DrupalJourneyStep[] => {
  const name = drupalJourneyAppName(options);
  const { binary } = options;
  const variant = options.variant ?? "11.4";
  if (variant === "11.5") {
    return [
      { id: "init", argv: [binary, "init", "--recipe", "drupal", "--name", name, "--yes"] },
      { id: "start", argv: [binary, "start"] },
      { id: "info", argv: [binary, "info"] },
      {
        id: "composer-json",
        argv: [binary, "exec", "appserver", "--", "test", "-f", "/app/composer.json"],
      },
      {
        id: "composer-stability",
        argv: [binary, "composer", "config", "minimum-stability", "beta"],
      },
      siteInstall(binary, name),
      {
        id: "pin-drush-15",
        argv: composerRequire(
          binary,
          `drupal/core-recommended:${DRUPAL_JOURNEY_CORE_115}`,
          `drush/drush:${DRUPAL_JOURNEY_DRUSH_15}@dev`,
        ),
      },
      { id: "dr-drush-commands", argv: [binary, "dr", "list"] },
      { id: "destroy", argv: [binary, "destroy", "-y"] },
    ];
  }
  return [
    { id: "init", argv: [binary, "init", "--recipe", "drupal", "--name", name, "--yes"] },
    { id: "start", argv: [binary, "start"] },
    { id: "info", argv: [binary, "info"] },
    {
      id: "composer-json",
      argv: [binary, "exec", "appserver", "--", "test", "-f", "/app/composer.json"],
    },
    {
      id: "pin-core",
      argv: composerRequire(binary, `drupal/core-recommended:${DRUPAL_JOURNEY_CORE_114}`),
    },
    {
      id: "remove-drush",
      argv: [binary, "composer", "remove", "drush/drush", "--no-interaction"],
    },
    {
      id: "drush-absent",
      argv: [binary, "exec", "appserver", "--", "test", "!", "-e", "/app/vendor/bin/drush"],
    },
    { id: "dr-without-drush", argv: [binary, "dr", "--version"] },
    {
      id: "require-drush",
      argv: composerRequire(binary, `drush/drush:${DRUPAL_JOURNEY_DRUSH_13}`),
    },
    {
      id: "drush-bin",
      argv: [binary, "exec", "appserver", "--", "test", "-x", "/app/vendor/bin/drush"],
    },
    { id: "drush-version", argv: [binary, "drush", "--version"] },
    siteInstall(binary, name),
    { id: "drush-uri", argv: [binary, "drush", "status", "--field=uri"] },
    { id: "destroy", argv: [binary, "destroy", "-y"] },
  ];
};

const stdoutHasUrl = (stdout: string): boolean => stdout.includes("http://") || stdout.includes("https://");

const firstHttpUrl = (text: string): string | undefined => {
  const match = text.match(/https?:\/\/[^\s"'<>]+/u);
  const url = match?.[0];
  if (url === undefined) return undefined;
  return url.replace(/[),.;]+$/u, "").replace(/\/$/u, "");
};

const expectedStepIds = (variant: DrupalJourneyVariant): readonly DrupalJourneyStepId[] =>
  variant === "11.5" ? DRUPAL_115_JOURNEY_STEP_IDS : DRUPAL_114_JOURNEY_STEP_IDS;

export const classifyDrupalJourney = (
  steps: readonly DrupalJourneyStepResult[],
  variant: DrupalJourneyVariant = "11.4",
): DrupalJourneyClassification => {
  const expected = expectedStepIds(variant);
  if (steps.length !== expected.length) {
    return failed(`Expected ${expected.length} steps, got ${steps.length}.`);
  }

  for (const [index, expectedId] of expected.entries()) {
    const step = steps[index];
    if (step === undefined || step.id !== expectedId) {
      return failed(`Step ${index} was not ${expectedId}.`);
    }
    if (step.exitCode !== 0) {
      return failed(`Step ${expectedId} exited with code ${step.exitCode}.`);
    }
  }

  const info = steps.find((step) => step.id === "info");
  if (info === undefined || !stdoutHasUrl(info.stdout)) {
    return failed("Info stdout did not include an http(s) URL.");
  }

  return { outcome: "passed", exitCode: 0 };
};

export const classifyDrupalJourneyContent = (
  steps: readonly DrupalJourneyStepResult[],
  variant: DrupalJourneyVariant,
): DrupalJourneyClassification => {
  const structural = classifyDrupalJourney(steps, variant);
  if (structural.outcome === "failed") return structural;

  if (variant === "11.4") {
    const drushVersion = steps.find((step) => step.id === "drush-version");
    if (drushVersion === undefined || !drushVersion.stdout.includes(DRUPAL_JOURNEY_DRUSH_13)) {
      return failed(`Drush ${DRUPAL_JOURNEY_DRUSH_13} was not reported.`);
    }
    const info = steps.find((step) => step.id === "info");
    const drushUri = steps.find((step) => step.id === "drush-uri");
    const statusUrl = drushUri === undefined ? undefined : firstHttpUrl(drushUri.stdout);
    if (statusUrl === undefined || info === undefined || !info.stdout.includes(statusUrl)) {
      return failed("Drush URI did not match the app URL.");
    }
    return { outcome: "passed", exitCode: 0 };
  }

  const drList = steps.find((step) => step.id === "dr-drush-commands");
  if (drList === undefined || !drList.stdout.toLowerCase().includes("updatedb")) {
    return failed("lando dr did not list Drush commands.");
  }
  return { outcome: "passed", exitCode: 0 };
};

type CliOptions = {
  readonly binary: string;
  readonly report: string;
  readonly appDir: string;
  readonly name?: string;
};

class DrupalJourneyArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DrupalJourneyArgumentError";
  }
}

const parseCliOptions = (args: readonly string[]): CliOptions => {
  const binary = valueAfter(args, "--binary");
  const report = valueAfter(args, "--report");
  const appDir = valueAfter(args, "--app-dir");
  const name = valueAfter(args, "--name");
  if (binary === undefined || report === undefined || appDir === undefined) {
    throw new DrupalJourneyArgumentError(
      "Usage: drupal-journey.ts --binary <path> --report <path> --app-dir <path> [--name <name>]",
    );
  }
  const resolved = { binary: resolve(binary), report: resolve(report), appDir: resolve(appDir) };
  return name === undefined ? resolved : { ...resolved, name };
};

const main = async (args: readonly string[]): Promise<void> => {
  const options = parseCliOptions(args);
  const variants: Array<{
    readonly variant: DrupalJourneyVariant;
    readonly name: string;
    readonly steps: DrupalJourneyStepResult[];
    readonly classification: DrupalJourneyClassification;
  }> = [];

  for (const variant of DRUPAL_JOURNEY_VARIANTS) {
    const planOptions: DrupalJourneyPlanOptions =
      options.name === undefined
        ? { binary: options.binary, variant }
        : { binary: options.binary, name: options.name, variant };
    const name = drupalJourneyAppName(planOptions);
    const plan = buildDrupalJourneyPlan(planOptions);
    const steps = await runJourneySteps(plan, options.appDir, name);
    const classification = classifyDrupalJourneyContent(steps, variant);
    variants.push({ variant, name, steps, classification });
    if (classification.outcome === "failed") break;
  }

  const failedVariant = variants.find((entry) => entry.classification.outcome === "failed");
  const classification: DrupalJourneyClassification =
    failedVariant?.classification ??
    (variants.length === DRUPAL_JOURNEY_VARIANTS.length
      ? { outcome: "passed", exitCode: 0 }
      : failed("Drupal journey did not finish both version variants."));
  const steps = variants.flatMap((entry) => entry.steps);
  const variant114 = variants.find((entry) => entry.variant === "11.4");
  const variant115 = variants.find((entry) => entry.variant === "11.5");
  const report = {
    schemaVersion: 1,
    id: "drupal-journey",
    steps,
    variants: variants.map((entry) => ({
      id: entry.variant,
      name: entry.name,
      steps: entry.steps,
      classification: entry.classification,
    })),
    classification,
    evidence: {
      info: evidenceFor(variant114?.steps ?? [], "info"),
      dr: evidenceFor(variant114?.steps ?? [], "dr-without-drush"),
      drush: evidenceFor(variant114?.steps ?? [], "drush-version"),
      drush15: evidenceFor(variant115?.steps ?? [], "dr-drush-commands"),
    },
  } as const;

  await writeAcceptanceReport(options.report, report, classification);
};

if (import.meta.main) await main(process.argv.slice(2));
