// Evaluate only the bundled templates with caller-supplied synthetic observations.
import assert from "node:assert/strict";
import { evaluateTemplateEither, parseExpressionEither } from "@lando/sdk/expressions";
import { serviceTypes } from "@lando/service-lando";
import { Result } from "effect";
import { source } from "../../core/src/recipes/builtin/node-ts/source.ts";

const options = { filePath: "/synthetic/.lando.yml" };
const web = source.config.services.web;
function evaluator(template) {
  const parsed = Result.getOrThrow(parseExpressionEither(template, options));
  return (env) => Result.getOrThrow(evaluateTemplateEither(parsed, { env }, options));
}
const type = evaluator(web.type);
const logLevel = evaluator(web.environment.LOG_LEVEL);
const marker = "synthetic-private-log-value";
const observation = (value) => ({ present: value !== undefined, value: value ?? "" });
const request = (version, log) => ({
  recipeId: source.id,
  environment: { LANDO_NODE_VERSION: observation(version), LOG_LEVEL: observation(log) },
});

function inspect(input) {
  const result = Bun.spawnSync([process.argv[2]], { stdin: Buffer.from(JSON.stringify(input)), env: {} });
  assert(!result.stdout.includes(marker) && !result.stderr.includes(marker), "Private log value disclosed");
  return result;
}

let accepted = 0;
function accept(version, log) {
  const env = {};
  if (version !== undefined) env.LANDO_NODE_VERSION = version;
  if (log !== undefined) env.LOG_LEVEL = log;
  const typeId = type(env);
  assert.equal(logLevel(env), log ?? "info");
  const service = serviceTypes.get(typeId);
  assert(service);
  const artifact = service.artifacts[typeId.slice("node:".length)];
  assert(artifact);
  const result = inspect(request(version, log));
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr.length, 0);
  assert.deepEqual(JSON.parse(result.stdout.toString()), {
    conclusive: true,
    requirements: [],
    primary: "web",
    services: [
      {
        name: "web",
        typeId,
        artifact,
        port: service.plannedPort({}),
        readyProbe: false,
        dependencies: [],
        mounts: [
          { kind: "bind", target: "/app", readOnly: false },
          { kind: "volume", target: "/root", readOnly: false },
          { kind: "volume", target: "/app/node_modules", readOnly: false },
          { kind: "volume", target: "/var/lib/lando/node-cache", readOnly: false },
          { kind: "inline", target: "/usr/local/lib/lando/node-package-cache.cjs", readOnly: true },
        ],
        appSteps: 0,
        artifactSteps: 0,
        framework: "",
        disableEndpoints: false,
      },
    ],
  });
  accepted++;
}

accept(undefined, undefined);
accept(undefined, marker);
accept("24", undefined);
accept("24", "");
for (const version of serviceTypes.get("node:lts").versions) accept(version, marker);

let refused = 0;
function refuse(input) {
  const result = inspect(input);
  assert.equal(result.exitCode, 2);
  assert.equal(result.stdout.length, 0);
  assert.equal(result.stderr.toString(), '"Unsupported"\n');
  refused++;
}

// Empty strings are present, so a blank version never selects the fallback.
for (const version of ["", " ", "24 ", "99", "node:24", "{{ env.X }}", "${X}"]) {
  assert.equal(type({ LANDO_NODE_VERSION: version }), `node:${version}`);
  refuse(request(version, marker));
}
for (const pattern of ["{{ x }}", "${X}", "\0"]) refuse(request("24", marker + pattern));
for (const variable of ["LANDO_NODE_VERSION", "LOG_LEVEL"]) {
  const value = variable === "LOG_LEVEL" ? marker : "24";
  for (const invalid of [
    undefined,
    { present: false, value },
    { present: true },
    { value },
    { ...observation(value), extra: true },
  ]) {
    const input = request("24", marker);
    input.environment[variable] = invalid;
    refuse(input);
  }
}
const valid = request("24", marker);
refuse({ ...valid, extra: true });
refuse({ ...valid, environment: { ...valid.environment, OTHER: observation(marker) } });
refuse({ ...valid, recipeId: "node-postgres" });
console.log(`Node TS observations passed: ${accepted} accepted, ${refused} refused.`);
