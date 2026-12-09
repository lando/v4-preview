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

export const DRUPAL_JOURNEY_STEP_IDS = [
  "init",
  "start",
  "info",
  "composer-json",
  "drush-bin",
  "drush-version",
  "dr-version",
  "site-install",
  "drush-uri",
  "dr-cache-rebuild",
  "destroy",
] as const;

export type DrupalJourneyStepId = (typeof DRUPAL_JOURNEY_STEP_IDS)[number];

export type DrupalJourneyStep = JourneyStep<DrupalJourneyStepId>;

export type DrupalJourneyStepResult = JourneyStepResult<DrupalJourneyStepId>;

export type DrupalJourneyClassification =
  | { readonly outcome: "passed"; readonly exitCode: 0 }
  | { readonly outcome: "failed"; readonly exitCode: 1; readonly reason: string };

export type DrupalJourneyPlanOptions = {
  readonly binary: string;
  readonly name?: string;
};

const failed = (reason: string): DrupalJourneyClassification => ({
  outcome: "failed",
  exitCode: 1,
  reason,
});

export const buildDrupalJourneyPlan = (options: DrupalJourneyPlanOptions): readonly DrupalJourneyStep[] => {
  const name = options.name ?? DEFAULT_NAME;
  const { binary } = options;
  return [
    { id: "init", argv: [binary, "init", "--recipe", "drupal", "--name", name, "--yes"] },
    { id: "start", argv: [binary, "start"] },
    { id: "info", argv: [binary, "info"] },
    {
      id: "composer-json",
      argv: [binary, "exec", "appserver", "--", "test", "-f", "/app/composer.json"],
    },
    {
      id: "drush-bin",
      argv: [binary, "exec", "appserver", "--", "test", "-x", "/app/vendor/bin/drush"],
    },
    { id: "drush-version", argv: [binary, "drush", "--version"] },
    { id: "dr-version", argv: [binary, "dr", "--version"] },
    {
      id: "site-install",
      // The bundled mariadb service creates user and password `lando` and a database named after the app.
      argv: [
        binary,
        "drush",
        "site:install",
        "minimal",
        `--db-url=mysql://lando:lando@database/${name}`,
        "-y",
      ],
    },
    { id: "drush-uri", argv: [binary, "drush", "status", "--field=uri"] },
    { id: "dr-cache-rebuild", argv: [binary, "dr", "cache:rebuild"] },
    { id: "destroy", argv: [binary, "destroy", "-y"] },
  ];
};

const httpUrls = (text: string): readonly string[] =>
  (text.match(/https?:\/\/[^\s"'<>,;)]+/gu) ?? []).map((url) => url.replace(/[./]+$/u, ""));

export const classifyDrupalJourney = (
  steps: readonly DrupalJourneyStepResult[],
): DrupalJourneyClassification => {
  if (steps.length !== DRUPAL_JOURNEY_STEP_IDS.length) {
    return failed(`Expected ${DRUPAL_JOURNEY_STEP_IDS.length} steps, got ${steps.length}.`);
  }

  for (const [index, expectedId] of DRUPAL_JOURNEY_STEP_IDS.entries()) {
    const step = steps[index];
    if (step === undefined || step.id !== expectedId) {
      return failed(`Step ${index} was not ${expectedId}.`);
    }
    if (step.exitCode !== 0) {
      return failed(`Step ${expectedId} exited with code ${step.exitCode}.`);
    }
  }

  const appUrls = httpUrls(steps.find((step) => step.id === "info")?.stdout ?? "");
  if (appUrls.length === 0) {
    return failed("Info stdout did not include an http(s) URL.");
  }
  const drushUrl = httpUrls(steps.find((step) => step.id === "drush-uri")?.stdout ?? "")[0];
  if (drushUrl === undefined || !appUrls.includes(drushUrl)) {
    return failed("Drush URI did not match the app URL.");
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
  const plan =
    options.name === undefined
      ? buildDrupalJourneyPlan({ binary: options.binary })
      : buildDrupalJourneyPlan({ binary: options.binary, name: options.name });

  const steps = await runJourneySteps(plan, options.appDir, options.name ?? DEFAULT_NAME);

  const classification = classifyDrupalJourney(steps);
  const report = {
    schemaVersion: 1,
    id: "drupal-journey",
    steps,
    classification,
    evidence: {
      info: evidenceFor(steps, "info"),
      drush: evidenceFor(steps, "drush-version"),
      dr: evidenceFor(steps, "dr-version"),
    },
  } as const;

  await writeAcceptanceReport(options.report, report, classification);
};

if (import.meta.main) await main(process.argv.slice(2));
