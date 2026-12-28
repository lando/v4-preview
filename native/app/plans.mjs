// Compare the compiled planner to actual assembled plans, not only helper outputs.
import assert from "node:assert/strict";
import { serviceTypes } from "@lando/service-lando";
import { BUNDLED_RECIPE_SOURCES } from "../../core/src/recipes/builtin/source-catalog.ts";
import { defaults, reference } from "./reference.mjs";

const binary = process.argv[2];
const metadataOnly = new Set(["compose", "minio", "node", "adminer", "phpmyadmin", "python", "varnish"]);
const recipes = new Set([
  "node-postgres",
  "toolbox",
  "empty",
  "lamp",
  "lemp",
  "joomla",
  "drupal",
  "astro",
  "sveltekit",
  "nextjs",
  "eleventy",
]);
const fixture = "fixture";
function run(services, recipeId = "", refusal = null) {
  const input = {
    config: { name: fixture, services },
    recipeId,
    domain: "example.test",
    registry: null,
    operation: "Info",
    requested: [],
  };
  const result = Bun.spawnSync([binary], { stdin: Buffer.from(JSON.stringify(input)) });
  assert.equal(result.exitCode, refusal ? 1 : 0, JSON.stringify(input) + result.stderr.toString());
  if (refusal) {
    assert.equal(result.stdout.length, 0);
    const issue = JSON.parse(result.stderr.toString());
    if (typeof refusal === "string") assert.equal(issue.tag, refusal);
    else assert.deepEqual(issue, refusal);
    return;
  }
  assert.equal(result.stderr.length, 0);
  return JSON.parse(result.stdout.toString()).plan;
}
function summary(plan) {
  return {
    primary: plan.primary,
    services: plan.services.map(({ config, ...service }) => ({ name: config.name, ...service })),
  };
}
for (const [type, key] of [
  ["node:24", "PORT"],
  ["postgres", "PGPORT"],
  ["mysql", "MYSQL_TCP_PORT"],
]) {
  for (const value of ["42", "bad", "65536", "0", ...(type === "mysql" ? ["33060", null] : [])]) {
    const error = await reference({
      name: fixture,
      services: { web: { type, ...(value === null ? { port: 33060 } : { environment: { [key]: value } }) } },
    }).catch((e) => e);
    assert.equal(error._tag, "LandofileValidationError");
    const [detail] = error.issues;
    run(
      [
        {
          name: "web",
          reference: type,
          ...(value === null ? { port: 33060 } : { settings: { environment: [{ key, value }] } }),
        },
      ],
      "",
      {
        tag: error._tag,
        path: detail.path,
        message: detail.message,
        remediation: detail.suggestion,
      },
    );
  }
}

let planned = 0;
let pins = 0;
for (const id of serviceTypes.keys()) {
  const service = { name: "web", reference: id };
  if (metadataOnly.has(id.split(":")[0]) && !id.startsWith("node:")) {
    run([service], "", "Unsupported");
    continue;
  }
  const extra = id === "lando" ? { image: "fixture:1" } : {};
  const actual = run([{ ...service, ...extra }]);
  const expected = await reference({ name: fixture, services: { web: { type: id, ...extra } } });
  assert.deepEqual(summary(actual), expected, id);
  planned++;
  for (const key of serviceTypes.get(id).versions ?? []) {
    const ref = `${id}:${key}`;
    if (id.includes(":") || serviceTypes.has(ref)) continue;
    const actualPin = run([{ name: "web", reference: ref }]);
    assert.deepEqual(
      summary(actualPin),
      await reference({ name: fixture, services: { web: { type: ref } } }),
      ref,
    );
    pins++;
  }
}
for (const id of BUNDLED_RECIPE_SOURCES.keys()) {
  if (!recipes.has(id)) {
    run([], id, "Unsupported");
    continue;
  }
  const doc = await defaults(id);

  const actual = run([], id);
  assert.deepEqual(summary(actual), await reference(doc), id);
  for (const { config: s } of actual.services) {
    const ref = doc.services[s.name];
    const opts = s.settings;
    assert.equal(s.reference, ref.type);
    assert.equal(s.image, ref.image ?? "");
    assert.deepEqual(s.volumes, ref.volumes ?? []);
    assert.deepEqual(s.ports, ref.ports ?? []);
    assert.equal(s.port, ref.port ?? null);
    assert.deepEqual(s.hosts, ref.routes ? ["fixture.example.test"] : []);
    assert.deepEqual(s.command, Array.isArray(ref.command) ? ref.command : []);
    assert.equal(s.shell, typeof ref.command === "string" ? ref.command : "");
    assert.deepEqual(opts?.appSteps ?? [], ref.build?.app.map((step) => step.run) ?? []);
    assert.deepEqual(
      opts?.environment ?? [],
      Object.entries(ref.environment ?? {}).map(([key, value]) => ({ key, value })),
    );
    for (const key of ["webroot", "composer", "via", "backend"])
      assert.equal(opts?.[key] ?? "", ref[key] ?? "");
    assert.equal(opts?.allowOverride ?? false, ref.allowOverride ?? false);
    assert.deepEqual(opts?.uploadDirs ?? [], ref.uploadDirs ?? []);
    assert.equal(opts?.mountTarget ?? "", ref.appMount?.target ?? "");
  }
}
const stacks = [
  {
    web: { type: "php:8.3", depends_on: ["db", "cache"] },
    db: { type: "mysql:8.4" },
    cache: { type: "redis:7" },
  },
  {
    web: { type: "node:24", port: 8081, depends_on: ["db", "cache"] },
    db: { type: "postgres:17" },
    cache: { type: "memcached" },
  },
  {
    web: { type: "nginx", backend: "php" },
    php: { type: "php:8.4", via: "fpm", depends_on: ["db"] },
    db: { type: "mariadb:11.8" },
  },
];
for (const services of stacks) {
  const input = Object.entries(services).map(([name, s]) => ({
    name,
    reference: s.type,
    port: s.port,
    dependencies: s.depends_on?.map((service) => ({ service })),
    settings: s.backend || s.via ? { backend: s.backend, via: s.via } : null,
  }));
  assert.deepEqual(summary(run(input)), await reference({ name: fixture, services }));
}
console.log(
  `Real planner projections passed: ${planned}/${serviceTypes.size} types, ${pins} additional pins, ${recipes.size}/${BUNDLED_RECIPE_SOURCES.size} recipes, ${stacks.length} stacks. All exclusions refused.`,
);
