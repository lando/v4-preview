// Compare the compiled planner to actual assembled plans, not only helper outputs.
import assert from "node:assert/strict";
import { serviceTypes } from "@lando/service-lando";
import { BUNDLED_RECIPE_SOURCES } from "../../core/src/recipes/builtin/source-catalog.ts";
import { defaults, reference, rendered } from "./reference.mjs";

const binary = process.argv[2];
const conditional = new Set(["compose", "minio", "node", "adminer", "phpmyadmin", "python", "varnish"]);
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
  "jekyll",
  "hugo",
]);
const fixture = "fixture";
function run(services, recipeId = "", refusal = null, inspectDraft = false, nodeProject = null) {
  const input = {
    config: { name: fixture, services },
    recipeId,
    inspectDraft,
    nodeProject,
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
  const output = JSON.parse(result.stdout.toString());
  return inspectDraft ? output : output.plan;
}
function summary(plan) {
  return {
    primary: plan.primary,
    services: plan.services.map(({ config, ...service }) => ({ name: config.name, ...service })),
  };
}
for (const [type, key, framework] of [
  ["node:24", "PORT"],
  ["python:3.12", "UVICORN_PORT", "fastapi"],
  ["python:3.13", "FLASK_RUN_PORT", "flask"],
  ["postgres", "PGPORT"],
  ["mysql", "MYSQL_TCP_PORT"],
]) {
  for (const value of ["42", "bad", "65536", "0", ...(type === "mysql" ? ["33060", null] : [])]) {
    const error = await reference({
      name: fixture,
      services: {
        web: {
          type,
          ...(framework ? { framework, appMount: false } : {}),
          ...(value === null ? { port: 33060 } : { environment: { [key]: value } }),
        },
      },
    }).catch((e) => e);
    assert.equal(error._tag, "LandofileValidationError");
    const [detail] = error.issues;
    run(
      [
        {
          name: "web",
          reference: type,
          ...(value === null
            ? { port: 33060 }
            : { settings: { framework, disableAppMount: !!framework, environment: [{ key, value }] } }),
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
  const family = id.split(":")[0];
  if (conditional.has(family) && !id.startsWith("node:")) {
    run([service], "", family === "python" || id === "node" ? "Unsupported" : "LandofileValidationError");
    if (id === "node") {
      const observation = (value) => ({ present: value !== undefined, value: value ?? "" });
      for (const [nvmrc, engine, port] of [
        ["v24.1.2", undefined, undefined],
        ["lts/*", ">=22", 8080],
        [undefined, ">=22 <26", 3100],
        ["22.12", "22.x", 9000],
      ]) {
        const project = {
          facts: { nvmrc: observation(nvmrc), engine: observation(engine) },
          packageManagerAbsent: true,
          yarnRcAbsent: true,
        };
        const actual = run(
          [
            { ...service, port, dependencies: [{ service: "db" }] },
            { name: "db", reference: "postgres" },
            { name: "worker", reference: "node" },
            { name: "pinned", reference: "node:22" },
          ],
          "",
          null,
          false,
          project,
        );
        const expected = await reference(
          {
            name: fixture,
            services: {
              web: { type: id, ...(port ? { port } : {}), depends_on: ["db"] },
              db: { type: "postgres" },
              worker: { type: "node" },
              pinned: { type: "node:22" },
            },
          },
          false,
          { nvmrc, engine },
        );
        assert.deepEqual(summary(actual), expected);
      }
      planned++;
      continue;
    }
    const image = ["minio", "compose"].includes(family) ? "fixture:1" : undefined;
    const backend = family === "varnish" ? "db" : undefined;
    const python = family === "python";
    const sibling = ["adminer", "phpmyadmin", "varnish"].includes(family);
    const doc = {
      name: fixture,
      services: {
        web: {
          type: id,
          ...(image ? { image } : {}),
          ...(backend ? { backend } : {}),
          ...(python ? { appMount: false } : {}),
        },
        ...(sibling ? { db: { type: "mariadb" } } : {}),
      },
    };
    const actual = run([
      { ...service, image, settings: { backend, disableAppMount: python } },
      ...(sibling ? [{ name: "db", reference: "mariadb" }] : []),
    ]);
    assert.deepEqual(summary(actual), await reference(doc), id);
    planned++;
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
  compareSettings(
    actual.services.map((s) => s.config),
    doc,
  );
}
function compareSettings(services, doc) {
  assert.deepEqual(
    services.map((s) => s.name),
    Object.keys(doc.services),
  );
  for (const s of services) {
    const ref = doc.services[s.name];
    const opts = s.settings;
    assert.equal(s.reference, ref.type);
    assert.equal(s.image, ref.image ?? "");
    assert.deepEqual(s.volumes, ref.volumes ?? []);
    assert.deepEqual(s.ports, ref.ports ?? []);
    assert.equal(s.port, ref.port ?? null);
    assert.deepEqual(s.hosts, ref.routes ? ["fixture.example.test"] : []);
    assert.deepEqual(s.command, Array.isArray(ref.command) ? ref.command : []);
    assert.equal(
      s.shell,
      typeof ref.command === "string" ? ref.command.replace("{{ service.port }}", String(ref.port)) : "",
    );
    assert.deepEqual(opts?.artifactSteps ?? [], ref.build?.artifact?.map((step) => step.run ?? step) ?? []);
    assert.deepEqual(opts?.appSteps ?? [], ref.build?.app?.map((step) => step.run ?? step) ?? []);
    assert.deepEqual(
      opts?.environment ?? [],
      Object.entries(ref.environment ?? {})
        .filter(([, v]) => !v.includes("{{"))
        .map(([key, value]) => ({ key, value })),
    );
    for (const key of ["webroot", "composer", "via", "backend", "framework"])
      assert.equal(opts?.[key] ?? "", ref[key] ?? "");
    assert.equal(opts?.allowOverride ?? false, ref.allowOverride ?? false);
    assert.deepEqual(opts?.uploadDirs ?? [], ref.uploadDirs ?? []);
    assert.equal(opts?.mountTarget ?? "", ref.appMount?.target ?? "");
  }
}
const preview = process.argv[3];
const structural = new Set(["django", "fastapi", "drupal-contrib", "wordpress-plugin"]);
const deferred = new Set([
  ...structural,
  "wordpress",
  "bedrock",
  "laravel",
  "craft",
  "drupal-cms",
  "symfony",
  "backdrop",
  "node-api",
  "mean",
  "rails",
]);
for (const id of BUNDLED_RECIPE_SOURCES.keys()) {
  const result = Bun.spawnSync([preview], { stdin: Buffer.from(JSON.stringify({ recipeId: id })) });
  assert.equal(result.exitCode, recipes.has(id) ? 0 : 2, id);
  if (!recipes.has(id) && !deferred.has(id)) {
    assert.equal(result.stdout.length, 0, id);
    continue;
  }
  // Feed unexpanded options and expressions through the real planner instead
  // of using the generator's replacement code or its service fixtures.
  const doc = await rendered(id);
  if (deferred.has(id) && !structural.has(id))
    compareSettings(run([], id, null, true).services, await defaults(id));
  const plan = await reference(doc, true);
  const actual = JSON.parse(result.stdout.toString());
  assert.equal(actual.conclusive, recipes.has(id), id);
  assert.equal(actual.requirements.length > 0, deferred.has(id), id);
  assert.equal(actual.primary, plan.primary, id);
  assert.deepEqual(
    actual.services,
    plan.services.map(({ plannedPort, dependsOn, ...s }) => {
      const authored = doc.services[s.name] ?? {};
      if (!s.typeId) {
        assert.equal(s.name, "python-env");
        s.typeId = "";
      }
      return {
        ...s,
        port: plannedPort,
        dependencies: dependsOn,
        appSteps: authored.build?.app?.length ?? 0,
        artifactSteps: authored.build?.artifact?.length ?? 0,
        framework: authored.framework ?? "",
        disableEndpoints: s.disableEndpoints ?? authored.endpoints?.length === 0,
      };
    }),
    id,
  );
}
for (const type of serviceTypes.keys()) {
  if (!type.startsWith("python:")) continue;
  for (const framework of ["django", "fastapi", "flask", "none"]) {
    const actual = run([{ name: "web", reference: type, settings: { framework, disableAppMount: true } }]);
    assert.deepEqual(
      summary(actual),
      await reference({ name: fixture, services: { web: { type, appMount: false, framework } } }),
      `${type} ${framework}`,
    );
  }
}
const stacks = [
  { ui: { type: "phpmyadmin", depends_on: ["zeta"] }, zeta: { type: "mariadb" }, alpha: { type: "mysql" } },
  { cache: { type: "varnish:7", backend: "web" }, web: { type: "php:8.3" } },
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
  `Real planner projections passed: ${planned}/${serviceTypes.size} types, ${pins} additional pins, ${recipes.size} selectable and ${deferred.size} preview-only of ${BUNDLED_RECIPE_SOURCES.size} recipes, ${stacks.length} stacks. All exclusions refused.`,
);
