import { expect } from "bun:test";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

const preview = "lando app:config:translate --from lando3 --format=json";

const Diagnostics = Schema.Array(ConfigTranslateDiagnostic);
type Review = NonNullable<ConfigTranslateDiagnostic["compatibility"]>;

/** Runs a conversion that has to succeed and returns its result with the PHP reviews decoded. */
const convert = (context: ScenarioContext, command = preview) =>
  Effect.gen(function* () {
    const run = yield* context.runCli(command);
    expect(run.exitCode, `${run.stderr}${run.stdout.slice(0, 2400)}`).toBe(0);
    const { diagnostics, targets } = JSON.parse(run.stdout).result;
    const reviews = Schema.decodeUnknownSync(Diagnostics)(diagnostics).flatMap(({ kind, compatibility }) => {
      if (compatibility === undefined) return [];
      expect(kind).toBe("needs-review");
      return [compatibility];
    });
    return { stdout: run.stdout, diagnostics, targets, reviews };
  });

const reviewOf = (reviews: readonly Review[], service: string): Review => {
  const [review, ...others] = reviews.filter((entry) => entry.service === service);
  if (review === undefined || others.length > 0) throw new Error(`Expected one PHP review for ${service}.`);
  return review;
};

const write = (context: ScenarioContext, file: string, content: string) =>
  Effect.promise(() => Bun.write(join(context.testDir, file), content));

const services = (context: ScenarioContext) =>
  Effect.map(
    context.runCli("lando app:config --format=json"),
    ({ stdout }) => JSON.parse(stdout).result.landofile.services,
  );

/** The example on the page: two PHP services that each own a build. Only appserver gets redis. */
const legacyLaravel = `name: old-laravel
recipe: laravel
config: {php: "8.3", cache: redis}
services:
  jobs:
    type: php:8.3
    via: cli
`;
const configured = { appserver: ["redis"], jobs: [] } as const;

export const compiledPhpAliasReview = (context: ScenarioContext) =>
  Effect.gen(function* () {
    yield* write(
      context,
      ".lando.dist.yml",
      `lando: "^4"
services:
  web:
    type: php:8.3
    extensions:
      - '{{ eq(default(env.PHP_EXTRA, "apcu"), "apcu") ? "apcu" : "bz2" }}'
`,
    );
    const legacy = "name: legacy-php-alias\nservices:\n  web:\n    type: lamp-php:8.6\n";
    yield* write(context, ".lando.yml", legacy);
    const { reviews } = yield* convert(context, `${preview} --file .lando.yml --write`);
    expect(reviews).toHaveLength(1);
    const review = reviewOf(reviews, "web");
    expect(review.phpVersion).toBe("8.6");
    expect(review.missing).toContain("soap");
    expect(review.uncertain).toEqual(["apcu", "bz2"]);
    expect(review.missing).not.toContain("apcu");
    expect(review.missing).not.toContain("bz2");
    expect(review.unavailable).toContain("imap");
    // An expression picks an extension, two files define the service, and --file selects one of them.
    expect(review).not.toHaveProperty("appendSelector");
    const local = `services:\n  web:\n    extensions: [${review.missing.join(", ")}]\n`;
    yield* write(context, ".lando.local.yml", local);
    const lint = yield* context.runCli("lando app:config:lint --format=json");
    expect(lint.exitCode, lint.stdout).toBe(0);
    expect(JSON.parse(lint.stdout).result.valid).toBe(true);
  });

export const appendOfferedExtension = (context: ScenarioContext) =>
  Effect.gen(function* () {
    yield* write(context, ".lando.yml", legacyLaravel);
    const shown = yield* convert(context);
    // The default output stays YAML that holds only the converted file.
    const human = yield* context.runCli("lando app:config:translate --from lando3");
    expect(human.exitCode, human.stderr).toBe(0);
    expect(Bun.YAML.parse(human.stdout)).toEqual(Bun.YAML.parse(shown.targets[0].content));
    const written = yield* convert(context, `${preview} --write`);
    expect(written.diagnostics).toEqual(shown.diagnostics);
    expect(written.reviews.map(({ service }) => service).sort()).toEqual(["appserver", "jobs"]);

    for (const service of ["appserver", "jobs"] as const) {
      const before = yield* services(context);
      expect(before[service].extensions ?? []).toEqual(configured[service]);
      const { appendSelector, ...review } = reviewOf(written.reviews, service);
      expect(appendSelector).toBe(`services.${service}.extensions[+]`);
      if (appendSelector === undefined) throw new Error(`Expected an append selector for ${service}.`);
      expect(review).toMatchObject({ phpVersion: "8.3", configured: configured[service] });
      expect(review.missing).toEqual(expect.arrayContaining(["ldap", "soap"]));
      expect(review.missing.includes("redis")).toBe(service === "jobs");
      expect(review.unavailable).toContain("oauth");
      expect(review).not.toHaveProperty("projectRequires");

      const dryRun = yield* context.runCli(["app:config:set", appendSelector, "soap", "--dry-run"]);
      expect(dryRun.exitCode, dryRun.stderr).toBe(0);
      expect(yield* services(context)).toEqual(before);
      for (const extension of ["soap", "ldap"]) {
        const saved = yield* context.runCli(["app:config:set", appendSelector, extension]);
        expect(saved.exitCode, saved.stderr).toBe(0);
      }
      // Appends land after the existing names, in order, and touch no other service or setting.
      expect(yield* services(context)).toEqual({
        ...before,
        [service]: { ...before[service], extensions: [...configured[service], "soap", "ldap"] },
      });
    }
    const lint = yield* context.runCli("lando app:config:lint --format=json");
    expect(JSON.parse(lint.stdout).result.valid, lint.stdout).toBe(true);
  });

export const composerRequirementsReview = (context: ScenarioContext) =>
  Effect.gen(function* () {
    yield* write(context, ".lando.yml", legacyLaravel);
    const plain = yield* convert(context);
    expect(plain.targets).toHaveLength(1);

    yield* write(context, "composer.json", '{ "require": { "ext-soap": "*" }');
    const unreadable = yield* convert(context);
    expect(unreadable.diagnostics).toEqual(plain.diagnostics);
    expect(unreadable.targets).toEqual(plain.targets);

    yield* write(
      context,
      "composer.json",
      JSON.stringify({
        require: { "ext-soap": "*", "ext-redis": "*", "ext-oauth": "*", "ext-zzmarker": "*", "ext-ldap": "" },
        "require-dev": { "ext-imagick": "*", "ext-zzdevmarker": "*" },
      }),
    );
    const shown = yield* convert(context);
    expect(shown.stdout).not.toContain("zzmarker");
    expect(shown.stdout).not.toContain("zzdevmarker");
    // The manifest only annotates the review. The converted files stay the same.
    expect(shown.targets).toEqual(plain.targets);
    for (const service of ["appserver", "jobs"] as const) {
      const { projectRequires, ...review } = reviewOf(shown.reviews, service);
      // Every service gets the same names, whichever of its lists hold them. require-dev (imagick)
      // and an empty constraint (ldap) don't count.
      expect([...(projectRequires ?? [])].sort()).toEqual(["oauth", "redis", "soap"]);
      expect(review).toEqual(reviewOf(plain.reviews, service));
    }
    const written = yield* convert(context, `${preview} --write`);
    expect(written.diagnostics).toEqual(shown.diagnostics);
  });
