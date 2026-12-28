// Exercise the real strict decoder boundary without printing fixture values.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";

const [inspect, config, root] = process.argv.slice(2);
const sentinel = "synthetic_unprintable";
writeFileSync(
  `${root}/.lando.yml`,
  `name: demo
services:
  web:
    type: node:24
    port: 8080
    command: ["node","app.js"]
    environment:
      PORT: "8080"
      PRIVATE_SENTINEL: "${sentinel}"
    depends_on: [db]
  db:
    type: postgres
`,
);
const decoded = Bun.spawnSync([config, "validate", root]);
assert.equal(decoded.exitCode, 0);
assert(decoded.stdout.includes(sentinel));

function check(input, status, tag) {
  const result = Bun.spawnSync([inspect], { stdin: Buffer.from(input) });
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
check(decoded.stdout, 0);
const doc = JSON.parse(decoded.stdout.toString());
const amend = (fields) =>
  JSON.stringify({ ...doc, services: { ...doc.services, web: { ...doc.services.web, ...fields } } });
check(amend({ depends_on: [{ service: sentinel }] }), 1, "LandofileValidationError");
check(amend({ environment: { PORT: sentinel } }), 1, "LandofileValidationError");
check(amend({ environment: { URL: "{{ services.db.url }}" } }), 2, "Unsupported");
for (const service of ["", "{{ app.name }}"]) {
  check(amend({ depends_on: [{ service, required: false }] }), 2, "Unsupported");
}
check(amend({ type: "minio", image: "  " }), 1, "LandofileValidationError");
check(amend({ unknown: sentinel }), 2, "Unsupported");
check(amend({ depends_on: [{ service: "db", unknown: sentinel }] }), 2, "Unsupported");
check(amend({}).replace('"web":', '"w\\u0065b":{"type":"postgres"},"web":'), 2, "Unsupported");
check(amend({}).replace('"PORT":', '"PORT":"1","PORT":'), 2, "Unsupported");
check('{"recipeId":"wordpress","recipeId":"lamp"}', 2, "Unsupported");
console.log("Strict config → desired state passed including refusals and output redaction.");
