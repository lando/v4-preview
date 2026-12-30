// Test only. Supply observations directly to the planner, without project discovery.
import assert from "node:assert/strict";
import {
  NodeInferenceError,
  resolveNodeInference,
} from "../../plugins/service-lando/src/services/node-inference.ts";
import { SUPPORTED_NODE_MAJORS } from "../../plugins/service-lando/src/services/node-versions.ts";

const binary = process.argv[2];
assert(binary, "Supply the compiled native app executable.");
const sentinel = "SYNTHETIC_PRIVATE_NODE_FACT";
const observation = (value) => ({ present: value !== undefined, value: value ?? "" });
const request = (nvmrc, engine) => ({
  nodeFacts: { nvmrc: observation(nvmrc), engine: observation(engine) },
});

function reference(nvmrc, engine) {
  const inputs = [];
  if (nvmrc !== undefined) inputs.push({ path: ".nvmrc", present: true, text: nvmrc });
  if (engine !== undefined)
    inputs.push({
      path: "package.json",
      present: true,
      text: JSON.stringify({ engines: { node: engine } }),
    });
  try {
    const selection = resolveNodeInference(inputs);
    return { typeId: "node", artifact: selection.artifact, source: selection.sourcePath };
  } catch (error) {
    if (error instanceof NodeInferenceError) return undefined;
    throw error;
  }
}

let successes = 0;
let refusals = 0;
function check(input, expected) {
  const result = Bun.spawnSync([binary], {
    env: {},
    stdin: Buffer.from(typeof input === "string" ? input : JSON.stringify(input)),
  });
  const label = `Node facts case ${successes + refusals + 1}`;
  assert(!result.stdout.includes(sentinel) && !result.stderr.includes(sentinel), label);
  assert.equal(result.exitCode, expected ? 0 : 2, label);
  assert.equal(result.stdout.toString(), expected ? JSON.stringify(expected) : "", label);
  assert.equal(result.stderr.toString(), expected ? "" : '"Unsupported"\n', label);
  if (expected) successes++;
  else refusals++;
}
function compare(nvmrc, engine) {
  check(request(nvmrc, engine), reference(nvmrc, engine));
}

compare(undefined, undefined);
compare(undefined, "bad-range");
compare("24", "bad-range");
for (const { major, codename } of SUPPORTED_NODE_MAJORS) {
  for (const prefix of ["", "v"]) {
    for (const suffix of ["", ".11", ".11.0"]) compare(`${prefix}${major}${suffix}`);
  }
  if (codename) {
    compare(codename);
    compare(`lts/${codename}`);
    compare(`  LTS/${codename.toUpperCase()} # ${sentinel}\r\n`);
  }
}
for (const text of [
  "24#abc\r22",
  "24#abc\r",
  "24#abc\r ",
  "24#abc\r\r\n",
  "24#abc\r\n",
  "24\r",
  "24\u0085",
  "24#abc\u2028",
  "24.",
  "24.0.",
  "24.00",
  "24#abc\u202822",
  "24#abc\u202922",
  "\ufeff24",
  "24\u00a0",
  "24\v",
  "24 # {{ignored}}",
  "24.9007199254740991",
  "24.9007199254740992",
  "lts",
  "lts/*",
  "lts/-0",
  "lts/-1",
  "lts/-01",
  "lts/-2",
  "lts/-3",
  "lts/+1",
  "lts/unknown",
  `# ${sentinel}\r\n \r\n  V24.1.2 # pin\r\n22`,
  "",
  "   ",
  `# ${sentinel}`,
  "20",
  "25.0.1",
  "24.01",
  "24.1.00",
  "24.1.0-beta",
  "24.1.0.2",
  "v24.x",
  "node",
  sentinel,
])
  compare(text);

// Compare channel selection and the precedence of compatible project pins.
// A conflict must refuse, even when engines alone would select a valid image.
for (const engine of [
  "",
  "*",
  "22",
  "24.x",
  "^26",
  ">=20",
  ">=24",
  ">=27",
  "<22",
  "<25",
  ">=22 <25",
  ">=23 <26",
  ">=26 <22",
  "25",
  sentinel,
]) {
  for (const nvmrc of [undefined, "22", "v24.1", "26.0.2", "lts/-1", "unknown"]) compare(nvmrc, engine);
}
const compared = successes + refusals;

// These inputs are deliberately beyond the native major-range grammar,
// including some valid npm expressions accepted by the TypeScript planner.
for (const engine of ["24.1", "24.1.2", "~24.1", "22 || 26", "^24.0.0", ">=22.1 <25"]) {
  check(request(undefined, engine));
  check(request("24.1.2", engine));
}
// Asking semver for the next minor here throws outside NodeInferenceError.
check(request("24.9007199254740991", "*"));
const good = request("24", undefined);
const { nvmrc, engine } = good.nodeFacts;
const raw = JSON.stringify(good);
for (const invalid of [
  { nodeFacts: { nvmrc } },
  { nodeFacts: { engine } },
  { nodeFacts: { nvmrc: { present: true }, engine } },
  { nodeFacts: { nvmrc, engine: { present: false } } },
  { nodeFacts: { nvmrc, engine: { present: false, value: sentinel } } },
  { nodeFacts: { nvmrc: { present: false, value: sentinel }, engine: observation("24") } },
  { nodeFacts: { nvmrc: { present: "true", value: "24" }, engine } },
  { nodeFacts: { nvmrc: { present: true, value: 24 }, engine } },
  { nodeFacts: { nvmrc: { ...nvmrc, extra: sentinel }, engine } },
  { nodeFacts: { nvmrc, engine, extra: sentinel } },
  { ...good, extra: sentinel },
  raw.replace('"nvmrc":', '"nvmrc":{},"nvmrc":'),
  raw.replace('"engine":', '"eng\\u0069ne":{},"engine":'),
  raw.replace('"present":true', '"present":false,"present":true'),
  raw.replace('"value":"24"', `"value":"${sentinel}","value":"24"`),
])
  check(invalid);
console.log(
  `Node facts passed: ${compared} differential cases, ${successes + refusals - compared} boundary refusals.`,
);
