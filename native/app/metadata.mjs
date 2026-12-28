// Compare the installed catalog surface to bundled sources, without reading the Blood generator.
import assert from "node:assert/strict";
import { BUNDLED_RECIPE_SOURCES } from "../../core/src/recipes/builtin/source-catalog.ts";
import { defaults, reference } from "./reference.mjs";

const result = Bun.spawnSync([process.argv[2]], { stdin: Buffer.from('{"catalog":true}') });
assert.equal(result.exitCode, 0, result.stderr.toString());
assert.equal(result.stderr.length, 0);
const rows = JSON.parse(result.stdout.toString());
assert.deepEqual(
  rows.map((row) => row.id),
  [...BUNDLED_RECIPE_SOURCES.keys()],
);

// Classify by the consumer's field, independently of the generator's expression matcher.
const variables = {
  connection: ["DATABASE_URL", "MONGO_URL", "REDIS_URL"],
  credentials: [
    "DB_PASSWORD",
    "CRAFT_DB_PASSWORD",
    "BACKDROP_SETTINGS",
    "LANDO_DRUPAL_CMS_DB_URL",
    "PGPASSWORD",
    "PGUSER",
    "SIMPLETEST_DB",
    "WORDPRESS_DB_NAME",
    "WORDPRESS_DB_PASSWORD",
    "WORDPRESS_DB_USER",
  ],
  route: ["WP_HOME", "WP_SITEURL", "PRIMARY_SITE_URL", "LANDO_SITE_URL"],
  expression: ["PGPORT", "SIMPLETEST_BASE_URL", "WORDPRESS_DB_HOST"],
  environment: ["LOG_LEVEL"],
};

async function blockers(id, config) {
  const { web, appserver } = config.services;
  switch (id) {
    case "django":
    case "fastapi": {
      assert.equal(web.framework, id);
      const { services } = await reference(config);
      assert(services.some((s) => s.name === "python-env"));
      assert.deepEqual(services.find((s) => s.name === "web").dependsOn.at(-1), {
        service: "python-env",
        condition: "service_completed_successfully",
        required: true,
      });
      return [{ service: "web", field: "type", adapter: "python-env" }];
    }
    case "drupal-contrib":
    case "wordpress-plugin":
      assert.deepEqual(appserver.mounts, ["site:/app"]);
      assert.equal(
        appserver.appMount.target,
        id === "drupal-contrib" ? "/app/web/modules/custom/example" : "/app/wp-content/plugins/example",
      );
      if (id === "wordpress-plugin")
        return [{ service: "appserver", field: "mounts", adapter: "nested mounts" }];
      assert.deepEqual(config.services.chrome.healthcheck.command, ["/opt/bin/check-grid.sh"]);
      assert.equal(config.services.chrome.shm_size, "2gb");
      return [
        { service: "appserver", field: "mounts", adapter: "nested mounts" },
        { service: "chrome", field: "healthcheck", adapter: "healthcheck" },
        { service: "chrome", field: "shm_size", adapter: "shared memory" },
      ];
    case "node-ts":
      assert.equal(web.type, 'node:{{ default(env.LANDO_NODE_VERSION, "lts") }}');
      assert.equal(web.environment.LOG_LEVEL, '{{ default(env.LOG_LEVEL, "info") }}');
      return [{ service: "web", field: "type", adapter: "environment" }];
    default:
      return [];
  }
}

function byField(a, b) {
  return `${a.service}.${a.field}`.localeCompare(`${b.service}.${b.field}`);
}

const counts = { selectable: 0, preview: 0, unavailable: 0 };
for (const row of rows) {
  const { id } = row;
  const config = await defaults(id);
  const requirements = await blockers(id, config);
  const unavailable = requirements.length !== 0;
  for (const [service, settings] of Object.entries(config.services)) {
    if (settings.creds) requirements.push({ service, field: "creds", adapter: "credentials" });
    if (settings.dotenv) requirements.push({ service, field: "dotenv", adapter: "dotenv" });
    for (const [key, value] of Object.entries(settings.environment ?? {})) {
      if (!value.includes("{{")) continue;
      const matches = Object.keys(variables).filter((adapter) => variables[adapter].includes(key));
      assert.equal(matches.length, 1, `${id}.${service}.${key}`);
      requirements.push({ service, field: `environment.${key}`, adapter: matches[0] });
    }
    for (const [phase, steps] of Object.entries(settings.build ?? {})) {
      if (steps.some((step) => step.user))
        requirements.push({ service, field: `build.${phase}.user`, adapter: "build user" });
    }
  }
  const status = unavailable ? "unavailable" : requirements.length ? "preview" : "selectable";
  counts[status]++;
  assert.deepEqual(
    { ...row, requirements: row.requirements.toSorted(byField) },
    {
      id,
      description: BUNDLED_RECIPE_SOURCES.get(id).description,
      status,
      requirements: requirements.sort(byField),
    },
    id,
  );
}
assert.deepEqual(counts, { selectable: 13, preview: 10, unavailable: 5 });
console.log("Catalog passed for 28 recipes (13 selectable, 10 previews, 5 unavailable).");

// Explicit absence is a separate caller-supplied profile. Never read process env.
const empty = Bun.spawnSync([process.argv[2]], {
  stdin: Buffer.from('{"recipeId":"node-ts","emptyEnvironment":true}'),
});
assert.equal(empty.exitCode, 0);
const projection = JSON.parse(empty.stdout.toString());
const expected = await reference(
  {
    name: "fixture",
    services: {
      web: {
        type: "node:lts",
        environment: { LOG_LEVEL: "info" },
        routes: [{ hostname: "fixture.example.test" }],
      },
    },
  },
  true,
);
assert.equal(projection.conclusive, true);
assert.deepEqual(projection.requirements, []);
assert.equal(projection.primary, expected.primary);
assert.deepEqual(
  projection.services,
  expected.services.map(({ plannedPort, dependsOn, ...service }) => ({
    ...service,
    port: plannedPort,
    dependencies: dependsOn,
    appSteps: 0,
    artifactSteps: 0,
    framework: "",
    disableEndpoints: false,
  })),
);
