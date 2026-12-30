// Test-only oracle. The native executable never imports these modules.
import assert from "node:assert/strict";
import { serviceTypes } from "@lando/service-lando";
import { Effect, Result } from "effect";
import { source as pg } from "../../core/src/recipes/builtin/node-postgres/source.ts";
import {
  selectInfoPlan,
  selectRebuildPlan,
  selectRestartPlan,
} from "../../engine/src/operations/service-selection.ts";
import { electPrimaryService } from "../../engine/src/planner/primary-service.ts";
import { resolveServiceArtifact } from "../../engine/src/planner/service-artifact.ts";
import { resolvePinnedArtifactTag, unsupportedServiceType } from "../../engine/src/planner/service-types.ts";
import { applyAuthoredDependencies } from "../../engine/src/services/authored-dependencies.ts";
import { validateServiceDependencies } from "../../engine/src/services/dependency-validation.ts";
import { plannedPort } from "../../plugins/service-lando/src/services/_port-helpers.ts";
import { landoServiceType } from "../../plugins/service-lando/src/services/lando.ts";
import {
  NODE_LISTENER,
  node22ServiceType,
  node24ServiceType,
  node26ServiceType,
  nodeLtsServiceType,
} from "../../plugins/service-lando/src/services/node.ts";
import {
  POSTGRES_DEFAULT_VERSION,
  POSTGRES_LISTENER,
  postgresServiceType,
} from "../../plugins/service-lando/src/services/postgres.ts";
import { defaults } from "./reference.mjs";

const binary = process.argv[2];
const recipes = await Promise.all(
  ["empty", "toolbox", pg.id].map(async (id) => ({ id, config: await defaults(id) })),
);
const domain = "example.test";
const name = "fixture";
const registry = [
  landoServiceType,
  postgresServiceType,
  nodeLtsServiceType,
  node22ServiceType,
  node24ServiceType,
  node26ServiceType,
].map((t) => ({
  id: t.id,
  defaultImage: t === postgresServiceType ? t.artifacts[POSTGRES_DEFAULT_VERSION] : "",
  defaultPort:
    t === postgresServiceType ? POSTGRES_LISTENER.port : t.id.startsWith("node:") ? NODE_LISTENER.port : null,
  readyProbe: t === postgresServiceType,
  versions: (t.versions ?? []).map((key) => ({ key, artifact: t.artifacts[key] })),
  dependencies: [],
}));
const operations = {
  Info: selectInfoPlan,
  Restart: selectRestartPlan,
  Start: selectRebuildPlan,
  Rebuild: selectRebuildPlan,
};
const edge = (service, condition = "service_started", required = true) => ({ service, condition, required });
const service = (name, reference = "postgres", dependencies = []) => ({ name, reference, dependencies });
function expand(id, appName, domain) {
  const source = recipes.find((r) => r.id === id).config;
  return {
    name: appName,
    primary: "primary" in source ? source.primary : "",
    services: Object.entries("services" in source ? source.services : {}).map(([name, s]) => ({
      name,
      reference: s.type,
      image: s.image,
      ports: s.ports,
      volumes: s.volumes,
      command: Array.isArray(s.command) ? s.command : [],
      shell: typeof s.command === "string" ? s.command : "",
      dependencies: s.depends_on?.map((n) => edge(n)) ?? [],
      hosts: s.routes?.map((r) =>
        r.hostname.replace("{{ planner.name }}", appName).replace("{{ router.defaultDomain }}", domain),
      ),
    })),
  };
}

function oracle(input) {
  const name = input.config.name;
  const config = input.recipeId ? expand(input.recipeId, name, input.domain) : input.config;
  const entries =
    input.registry ?? [...serviceTypes.keys()].map((id) => registry.find((t) => t.id === id) ?? { id });
  const services = config.services ?? [];
  const primary = electPrimaryService({
    services: services.map((s) => s.name),
    explicit: config.primary || undefined,
  });
  if (primary.status === "invalid")
    return {
      tag: "LandofileValidationError",
      path: primary.issue.path,
      message: primary.issue.message,
      remediation: primary.issue.suggestion,
    };
  const planned = [];
  const failure = (e) => ({
    tag: e._tag,
    path: e.issues[0].path,
    message: e.message,
    remediation: e.remediation,
  });
  for (const s of services) {
    const split = s.reference.lastIndexOf(":");
    const exact = entries.find((t) => t.id === s.reference);
    const t =
      exact ??
      (split > 0 &&
        split < s.reference.length - 1 &&
        entries.find((t) => t.id === s.reference.slice(0, split)));
    if (!t)
      return failure(
        unsupportedServiceType(
          "/app",
          s.name,
          s.reference,
          entries.map((e) => e.id),
        ),
      );
    const version = split > 0 && (!exact || t.versions?.length) ? s.reference.slice(split + 1) : undefined;
    const pin = Effect.runSync(
      Effect.result(
        resolvePinnedArtifactTag(
          "/app",
          s.name,
          {
            id: t.id,
            versions: t.versions?.map((v) => v.key),
            artifacts: Object.fromEntries(
              (t.versions ?? []).filter((v) => v.artifact).map((v) => [v.key, v.artifact]),
            ),
          },
          version,
        ),
      ),
    );
    if (Result.isFailure(pin)) return failure(pin.failure);
    if (!s.image && !pin.success && !t.defaultImage) {
      return failure(resolveServiceArtifact({ serviceTypeId: t.id }, { name: s.name }, []));
    }
    const { dependsOn } = applyAuthoredDependencies(
      { dependsOn: t.dependencies ?? [] },
      { depends_on: s.dependencies },
    );
    const normalized = {
      disableEndpoints: false,
      settings: null,
      name: s.name,
      reference: s.reference,
      image: s.image ?? "",
      command: s.command ?? [],
      shell: s.shell ?? "",
      port: s.port ?? null,
      ports: s.ports ?? [],
      volumes: s.volumes ?? [],
      hosts: s.hosts ?? [],
      dependencies: s.dependencies,
    };
    planned.push({
      config: normalized,
      plannedPort: t.defaultPort ? plannedPort(s, { port: t.defaultPort }) : (s.port ?? null),
      typeId: t.id,
      artifact: s.image || pin.success || t.defaultImage,
      readyProbe: t.readyProbe ?? false,
      dependsOn,
    });
  }
  const plan = {
    name,
    provider: "fixture",
    stores: [],
    routes: [],
    fileSync: [],
    services: Object.fromEntries(
      planned.map((s) => [
        s.config.name,
        {
          name: s.config.name,
          mounts: [],
          extensions: {},
          dependsOn: s.dependsOn,
          ...(s.readyProbe
            ? {
                healthcheck: {
                  kind: "command",
                  command: ["true"],
                  intervalSeconds: 10,
                  timeoutSeconds: 5,
                  retries: 5,
                  startPeriodSeconds: 0,
                },
              }
            : {}),
        },
      ]),
    ),
  };
  const validation = Effect.runSync(Effect.result(validateServiceDependencies("/app", plan.services)));
  if (Result.isFailure(validation)) return failure(validation.failure);
  const selection = Effect.runSync(
    Effect.result(operations[input.operation ?? "Info"](plan, input.requested ?? [])),
  );
  if (Result.isFailure(selection)) {
    const e = selection.failure;
    return {
      tag: e._tag,
      operation: e.operation,
      service: e.service,
      message: e.message,
      remediation: e.remediation,
      ...e.details,
    };
  }
  return {
    plan: { name, primary: primary.primary ?? "", services: planned },
    selected: Object.keys(selection.success.services),
  };
}
let count = 0;
function compare(input) {
  const request = {
    domain,
    config: { name },
    recipeId: "",
    registry: null,
    operation: "Info",
    requested: [],
    ...input,
  };
  const expected = oracle(request);
  const result = Bun.spawnSync([binary], { stdin: Buffer.from(JSON.stringify(request)) });
  const error = "tag" in expected;
  assert.equal(result.exitCode, error ? 1 : 0, JSON.stringify(request) + result.stderr.toString());
  assert.equal(result.stdout.toString(), error ? "" : JSON.stringify(expected));
  assert.equal(result.stderr.toString(), error ? `${JSON.stringify(expected)}\n` : "");
  count++;
}
for (const r of recipes) compare({ recipeId: r.id });
for (const operation of Object.keys(operations)) {
  for (const requested of [
    [],
    ["web"],
    ["database", "web", "database"],
    ["wrong"],
    ["bad", ""],
    ["web", "web"],
  ]) {
    compare({ recipeId: pg.id, operation, requested });
  }
}
const web = service("web", "node:lts", [edge("db")]);
const db = service("db");
for (const primary of ["db", "wbe", "other", "databse"])
  compare({ config: { name, primary, services: [web, db] } });
for (const reference of [
  "postgres:14",
  "postgres:17",
  "node:22",
  "node:24",
  "node:26",
  "node:99",
  "other",
  "lando:1",
]) {
  compare({ config: { name, services: [service("a", reference)] } });
}
compare({ config: { name, primary: "web" } });
compare({ config: { name }, requested: ["bad"] });
compare({ config: { name, services: [{ ...db, port: 8080 }] } });
compare({ config: { name, services: [web] } });
compare({ config: { name, services: [web, service("db", "postgres", [edge("web")])] } });
compare({
  config: { name, services: [service("loop", "postgres", [edge("loop", "service_started", false)])] },
});
compare({ config: { name, services: [service("a", "postgres", [edge("x", "service_started", false)])] } });
compare({ config: { name, services: [service("a", "postgres", [edge("db", "service_healthy")]), db] } });
compare({
  config: { name, services: [service("a", "postgres", [edge("web", "service_healthy")]), web, db] },
});
compare({ config: { name, services: [web, db] }, registry: [] });
compare({
  config: { name, services: [web, db] },
  registry: registry.map((t) => ({
    ...t,
    dependencies: t.id === "node:lts" ? [edge("db", "service_healthy")] : [],
  })),
});
for (let bits = 0; bits < 64; bits++) {
  let bit = 0;
  const names = ["web", "db", "job", "cache"];
  const services = names.map((id, i) =>
    service(
      id,
      "postgres",
      names
        .slice(i + 1)
        .filter(() => bits & (1 << bit++))
        .map((n) => edge(n)),
    ),
  );
  compare({ config: { name, services }, operation: "Rebuild", requested: ["web", "job"] });
}
for (const reference of ["demo", "demo:1", "demo:2"]) {
  compare({
    config: { name, services: [service("svc", reference)] },
    registry: [{ id: "demo", versions: [{ key: "1", artifact: "" }] }],
  });
}
compare({
  config: { name, services: [service("svc", "demo:1")] },
  registry: [
    { id: "demo", defaultImage: "base" },
    { id: "demo:1", defaultImage: "exact" },
  ],
});
compare({
  config: { name, services: [service("svc", "postgres", [edge("db"), edge("db", "service_healthy")]), db] },
});
compare({ config: { name: "another-app" }, domain: "local.test", recipeId: "node-postgres" });
compare({ config: { name, primary: "apiweb", services: [service("api-web"), service("api_web")] } });
compare({
  config: {
    name,
    services: [
      { ...web, image: "local:node" },
      { ...db, reference: "postgres:17", image: "local:pg" },
    ],
  },
});
compare({
  config: {
    name,
    services: [service("job", "postgres", [edge("db", "service_completed_successfully")]), db],
  },
});
console.log(count, "compiled differential cases passed");

const malformed = [
  [1, { config: { name, services: [service("2")] } }],
  [2, { config: { name, unknown: true } }],
  [2, { config: { name, services: [{ ...db, entrypoint: "unknown" }] } }],
  [1, { config: { name, services: [{ ...db, command: ["true"], shell: "true" }] } }],
  [1, { config: { name, services: [{ ...db, port: 65536 }] } }],
  [1, { config: { name, services: [db, db] } }],
  [1, { config: { name, services: [service("a", "lando")] } }],
  [1, { config: { name, services: [service("a", "postgres", [edge("bad", "bogus", false)])] } }],
  [1, { config: { name, services: [db] }, recipeId: "empty" }],
  [1, { registry: [{ id: "a" }, { id: "a" }] }],
  [1, { recipeId: "unsupported" }],
];
for (const [code, input] of malformed) {
  const request = {
    domain,
    config: { name },
    recipeId: "",
    registry: null,
    operation: "Info",
    requested: [],
    ...input,
  };
  const result = Bun.spawnSync([binary], { stdin: Buffer.from(JSON.stringify(request)) });
  assert.equal(result.exitCode, code, JSON.stringify(request));
  assert.equal(result.stdout.toString(), "");
  assert(result.stderr.length > 0);
}
console.log(malformed.length, "rejection cases passed");
