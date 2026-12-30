// Only the linked build can validate a single in-memory canonical layer.
import assert from "node:assert/strict";
import { reference } from "./reference.mjs";

const [standalone, linked] = process.argv.slice(2);
const sentinel = "synthetic_unprintable";
const yaml = `name: demo
services:
  web:
    type: node:24
    port: 8080
    command: ["node","planner.js"]
    environment:
      PORT: "8080"
      PRIVATE_SENTINEL: "${sentinel}"
    depends_on: [db]
  db:
    type: postgres
`;
function check(binary, input, status, tag) {
  const result = Bun.spawnSync([binary], {
    stdin: Buffer.from(typeof input === "string" ? input : JSON.stringify(input)),
  });
  assert(!result.stdout.includes(sentinel) && !result.stderr.includes(sentinel));
  assert.equal(result.exitCode, status);
  if (status) {
    assert.equal(result.stdout.length, 0);
    assert.equal(JSON.parse(result.stderr.toString()), tag);
  } else {
    assert.equal(result.stderr.length, 0);
    assert.deepEqual(JSON.parse(result.stdout.toString()), { conclusive: true, services: 2 });
  }
}
check(standalone, { yaml }, 2, "Unsupported");
check(linked, { yaml }, 0);
const bare = yaml.replace("node:24", "node");
const nodeProject = {
  packageManagerAbsent: true,
  yarnRcAbsent: true,
  facts: {
    nvmrc: { present: true, value: "v24.1.2" },
    engine: { present: true, value: ">=22 <26" },
  },
};
check(linked, { yaml: bare, nodeProject }, 0);
check(linked, { yaml: bare.replace('"8080"', '"8081"'), nodeProject }, 1, "LandofileValidationError");
for (const input of [
  { yaml: bare },
  { yaml: bare.replace("type: node", "type: node\n    packageRoot: nested"), nodeProject },
  { yaml, nodeProject },
  { yaml: bare.replace("type: node", "type: node\n    image: fixture:1"), nodeProject },
  { yaml: bare, nodeProject: { ...nodeProject, packageManagerAbsent: false } },
  { yaml: bare, nodeProject: { ...nodeProject, yarnRcAbsent: false } },
  { yaml: bare, nodeProject: { ...nodeProject, yarnRcAbsent: undefined } },
  {
    yaml: bare,
    nodeProject: { ...nodeProject, facts: { ...nodeProject.facts, engine: { present: true, value: "<22" } } },
  },
])
  check(linked, input, 2, "Unsupported");
check(standalone, { yaml: bare, nodeProject }, 2, "Unsupported");
for (const binary of [standalone, linked]) {
  for (const raw of [
    { name: "demo", services: { web: { type: "postgres" } } },
    { name: "demo", validated: true, services: {} },
    { yaml, catalog: true },
    { catalog: false },
    { recipeId: "lamp", emptyEnvironment: true },
    '{"catalog":true,"catalog":true}',
    '{"recipeId":"wordpress","recipeId":"lamp"}',
    '{"recipeId":"lamp","recipe\\u0049d":"lamp"}',
  ])
    check(binary, raw, 2, "Unsupported");
}
const invalid = (text, tag = "LandofileValidationError") =>
  check(linked, { yaml: text }, tag === "Unsupported" ? 2 : 1, tag);
invalid(yaml.replace("[db]", `[${sentinel}]`));
invalid(yaml.replace('"8080"', sentinel));
invalid(yaml.replace(sentinel, "{{ services.db.url }}"), "Unsupported");
invalid(yaml.replace(sentinel, "${UNRESOLVED}"), "Unsupported");
invalid(yaml.replace(sentinel, "\\u0024{UNRESOLVED}"), "Unsupported");
invalid(`${yaml}unknown: ${sentinel}`);
invalid(`${yaml}name: second`, "LandofileParseError");
invalid(yaml.replace("node:24", "python:3.13"), "Unsupported");
invalid('name: demo\nservices:\n  web:\n    type: minio\n    image: "  "');
for (const type of ["php:8.3", "apache"]) {
  const project = (path) => `name: demo
services:
  web:
    type: ${type}
    webroot: "${path}"
  db:
    type: postgres
`;
  for (const path of ["public", "site/../public", "/srv/public", "bad path", "../outside"]) {
    const expected = await reference({
      name: "demo",
      services: { web: { type, webroot: path }, db: { type: "postgres" } },
    }).catch((e) => e);
    if (expected._tag === "LandofileValidationError") {
      assert.deepEqual(expected.issues[0].path, ["services", "web", "webroot"]);
      invalid(project(path), "Unsupported");
    } else {
      assert.equal(expected.services.length, 2);
      check(linked, { yaml: project(path) }, 0);
    }
  }
}
console.log("Strict linked config passed, including unverified JSON refusal and output redaction.");
