import { expect } from "bun:test";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

const preview = "lando app:config:translate --from lando3 --format=json";

const Diagnostics = Schema.Array(ConfigTranslateDiagnostic);
type Review = NonNullable<ConfigTranslateDiagnostic["compatibility"]>;

/** Runs a conversion that has to succeed and returns its result with the PHP reviews decoded. */
export const convert = (context: ScenarioContext, command = preview) =>
  Effect.gen(function* () {
    const run = yield* context.runCli(command);
    expect(run.exitCode, `${run.stderr}${run.stdout.slice(0, 2400)}`).toBe(0);
    const { diagnostics, targets, written } = JSON.parse(run.stdout).result;
    const notes = Schema.decodeUnknownSync(Diagnostics)(diagnostics);
    const reviews = notes.flatMap(({ kind, compatibility }) => {
      if (compatibility === undefined) return [];
      expect(kind).toBe("needs-review");
      return [compatibility];
    });
    const restorations = notes.flatMap(({ restoredPhpExtensions }) => restoredPhpExtensions ?? []);
    return { stdout: run.stdout, diagnostics, targets, written, reviews, restorations };
  });

export const reviewOf = (reviews: readonly Review[], service: string): Review => {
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
      // Appends keep the names a variant adds, and touch no other service or setting.
      expect(yield* services(context)).toEqual({
        ...before,
        [service]: { ...before[service], extensions: ["soap", "ldap", ...configured[service]] },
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

const restore = `${preview} --restore-php-extensions`;

export const restoreStockPhpExtensions = (context: ScenarioContext) =>
  Effect.gen(function* () {
    yield* write(
      context,
      ".lando.yml",
      "name: demo\nservices:\n  worker: {type: 'php:8.3', api: 3}\n  custom: {type: 'php:8.3', api: 3}\n",
    );
    yield* write(context, ".lando.local.yml", "services: {custom: {overrides: {image: 'custom:1'}}}\n");
    yield* write(context, "composer.json", '{"require":{"ext-soap":"*","ext-oauth":"*"}}\n');

    const audit = yield* convert(context);
    expect(audit.restorations).toEqual([]);
    for (const { content } of audit.targets) expect(content).not.toContain("extensions:");

    const shown = yield* convert(context, restore);
    const written = yield* convert(context, `${restore} --write`);
    expect(written.diagnostics).toEqual(shown.diagnostics);
    expect(shown.restorations).toEqual([
      { service: "worker", targetLayer: "canonical", names: expect.arrayContaining(["soap"]) },
    ]);
    expect(reviewOf(shown.reviews, "worker")).toMatchObject({
      unavailable: expect.arrayContaining(["oauth"]),
    });
    const names = shown.restorations[0]?.names ?? [];
    expect(names).not.toContain("oauth");
    expect(names).toEqual([...new Set(names)]);
    for (const { path, content } of shown.targets) {
      expect(yield* Effect.promise(() => Bun.file(path).text())).toBe(content);
    }
    const canonical = Bun.file(join(context.testDir, ".lando.yml"));
    const content = yield* Effect.promise(() => canonical.text());
    const parsed = Bun.YAML.parse(content);
    expect(parsed).toMatchObject({ services: { worker: { extensions: names } } });
    expect(parsed).not.toHaveProperty("services.custom.extensions");

    const repeated = yield* convert(context, `${restore} --write`);
    expect(repeated.written).toEqual([]);
    expect(repeated.restorations).toEqual([]);
    expect(yield* Effect.promise(() => canonical.text())).toBe(content);
  });

export const restorePhpExtensionsInSelectedLayer = (context: ScenarioContext) =>
  Effect.gen(function* () {
    const canonical = 'name: demo\nlando: "^4"\nservices: {web: {type: "php:8.3", extensions: [soap]}}\n';
    yield* write(context, ".lando.yml", canonical);
    yield* write(context, ".lando.local.yml", "services: {worker: {type: 'php:8.3', api: 3}}\n");

    const command = `${restore} --file .lando.local.yml`;
    const shown = yield* convert(context, command);
    const written = yield* convert(context, `${command} --write`);
    const local = join(context.testDir, ".lando.local.yml");
    expect(written.written).toEqual([local]);
    expect(shown.targets).toMatchObject([{ path: local }]);
    expect(written.diagnostics).toEqual(shown.diagnostics);
    expect(shown.restorations).toEqual([
      { service: "worker", targetLayer: "local", names: expect.arrayContaining(["soap"]) },
    ]);
    expect(yield* Effect.promise(() => Bun.file(local).text())).toBe(shown.targets[0].content);
    expect(yield* Effect.promise(() => Bun.file(join(context.testDir, ".lando.yml")).text())).toBe(canonical);
  });
