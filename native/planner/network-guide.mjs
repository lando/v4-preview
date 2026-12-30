// Run from a bootstrapped pinned source checkout. Run only the fixed lint argv.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

assert.equal(process.argv.length, 4, "Usage: bun network-guide.mjs REFERENCE NATIVE");
const [reference, native] = process.argv.slice(2).map((path) => resolve(path));
const source = process.cwd();
const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: source });
assert.equal(head.exitCode, 0);
assert.equal(head.stdout.toString().trim(), "48d4e918701ed311fcef13826167c09619fdc4f2");
const { readExecutableGuide } = await import(join(source, "scripts/guides/cases.ts"));
const guide = await readExecutableGuide(source, "docs/guides/config/networks.mdx");
const selected = [
  ["undeclared-network-fails-lint", "networks-undeclared", 5],
  ["misdeclared-networks-fail-lint", "networks-misdeclared", 4],
  ["pinned-address-fails-lint", "networks-pinned-address", 5],
  ["service-name-alias-fails-lint", "networks-service-name-alias", 5],
];

function snapshot(path) {
  const stat = lstatSync(path, { bigint: true });
  assert(stat.isDirectory() || stat.isFile(), "Unexpected fixture entry");
  const content = stat.isDirectory()
    ? readdirSync(path)
        .sort()
        .map((name) => [name, snapshot(join(path, name))])
    : readFileSync(path);
  return [stat.ino, stat.mode, stat.ctimeNs, stat.mtimeNs, content];
}

function compare(content, props, label) {
  const root = mkdtempSync("/tmp/lando-network-guide-");
  try {
    const cwd = join(root, "app");
    mkdirSync(cwd);
    writeFileSync(join(cwd, ".lando.yml"), content);
    // Same isolated allowlist as native/fixtures.py.
    const env = {
      HOME: join(root, "home"),
      PATH: "/usr/bin:/bin",
      TMPDIR: root,
      NO_COLOR: "1",
      LANG: "C.UTF-8",
      LANDO_USER_CONF_ROOT: join(root, "conf"),
      LANDO_USER_DATA_ROOT: join(root, "data"),
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system"),
      LANDO_CONFIG__TELEMETRY__ENABLED: "0",
    };
    mkdirSync(env.HOME);
    function lint(binary) {
      const { exitCode, stdout, stderr } = Bun.spawnSync([binary, "app:config:lint", "--format=json"], {
        cwd,
        env,
        stdin: "ignore",
      });
      return { exitCode, stdout, stderr };
    }
    const before = snapshot(root);
    const actual = lint(native);
    assert.deepEqual(snapshot(root), before, label);
    if (!props) {
      assert.equal(actual.exitCode, 2, label);
      assert.equal(actual.stderr.length, 0, label);
      assert(!actual.stdout.includes("synthetic-never-print"), label);
      const response = JSON.parse(actual.stdout.toString());
      assert.equal(response.ok, false, label);
      assert.equal(response.error._tag, "NativeUnsupportedError", label);
      return;
    }
    const fixture = snapshot(cwd);
    const expected = lint(reference);
    assert.deepEqual(snapshot(cwd), fixture, label);
    assert.equal(expected.exitCode, props.expectExit, label);
    if (props.expect) assert.match(expected.stdout.toString(), new RegExp(props.expect.stdout.regex), label);
    if (
      actual.exitCode !== expected.exitCode ||
      !actual.stdout.equals(expected.stdout) ||
      !actual.stderr.equals(expected.stderr)
    ) {
      mismatches.push(label);
      firstMismatch ??= { actual, expected };
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const mismatches = [];
let firstMismatch;
let invocations = 0;
for (const [id, fixture, count] of selected) {
  const matches = guide.scenarios.filter((scenario) => scenario.id === id);
  assert.equal(matches.length, 1, id);
  const components = matches[0].steps.flatMap((step) => step.components);
  assert.deepEqual(
    components.map((item) => item.kind),
    ["UseFixture", "Run", ...Array(count - 1).fill("Verify"), "Cleanup"],
    id,
  );
  assert.deepEqual(components[0].props, { name: fixture });
  assert.deepEqual(components.at(-1).props, {});
  const directory = join(source, "docs/guides/networks/fixtures", fixture);
  assert.deepEqual(readdirSync(directory), [".lando.yml"]);
  const file = join(directory, ".lando.yml");
  assert(lstatSync(file).isFile());
  for (const { kind, props, line } of components.slice(1, -1)) {
    const label = `${id} line ${line}`;
    const allowed = { command: "lando app:config:lint --format=json", expectExit: 1 };
    if (kind === "Verify") {
      const regex = props.expect.stdout.regex;
      assert.equal(typeof regex, "string");
      allowed.expect = { stdout: { regex } };
    }
    assert.deepEqual(props, allowed, label);
    compare(readFileSync(file), props, label);
    invocations++;
  }
}
assert.equal(invocations, 19);
// Independent of the guide AST. Shift source coordinates and vary the names
// used in diagnostics so reproducing the published examples alone cannot pass.
const header = `# Synthetic network checks

name: orchard
`;
const service = `services:
  worker:
    type: compose
    image: busybox:1.37
`;
const declared = "networks:\n  garden: {}\n";
const membership = "    networks: [garden]\n";
const attachment = "    networks:\n      garden:\n";
const invalid = {
  missing: header + service + membership,
  declaredBlock: `${header}networks:\n  default: {}\n${service}    networks:\n      - default\n`,
  combined:
    header +
    "networks:\n  garden:\n    name: custom\n  default: {}\n" +
    service +
    "    networks: [zoo, garden, api]\n",
  fragmentFirst: `${header}networks:\n  default: {}\n${service}${attachment}        ipv4_address: 10.3.0.6\n`,
  declarations:
    header +
    `networks:
  default: {}
  garden:
    name: orchard_name
  sharednet:
    external: true
    driver: bridge
` +
    service +
    "    networks: [garden, sharednet]\n",
  address: `${header + declared + service + attachment}        ipv4_address: 10.4.0.9\n`,
  alias: `${header + declared + service + attachment}        use_service_name_alias: true\n`,
};
for (const [label, content] of Object.entries(invalid)) compare(content, { expectExit: 1 }, label);

const refused = {
  valid: header + declared + service + membership,
  badImage: header + service.replace("busybox:1.37", "aa/..") + membership,
  reserved: header + service.replace("worker:", "constructor:") + membership,
  block: `${header + service}    networks:\n      - garden\n`,
  expression: `${header + service}    networks: ["{{ planner.name }}"]\n`,
  merge: `${header}networks:\n  garden: &base {}\n  joined:\n    <<: *base\n${service}${membership}`,
  extra: `${header + service}    other: synthetic-never-print\n${membership}`,
  duplicate: `${header + service}    networks: [garden, garden]\n`,
  sensitive: `${header + service}    networks: [synthetic-never-print-token]\n`,
  unknown: `${header + declared + service + attachment}        unsupported: synthetic-never-print\n`,
};
for (const [label, content] of Object.entries(refused)) compare(content, null, label);
if (firstMismatch) {
  console.error("Network lint mismatches:", mismatches);
  assert.deepEqual(firstMismatch.actual, firstMismatch.expected, mismatches[0]);
}
console.log(`Networks guide passed: ${selected.length} scenarios, ${invocations} lint comparisons.`);
console.log(
  `Synthetic controls passed: ${Object.keys(invalid).length} comparisons, ${Object.keys(refused).length} refusals.`,
);
