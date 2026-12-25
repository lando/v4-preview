import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { commandModule, createPluginInputsFixture } from "./fixtures/plugin-inputs-fixture.ts";

let f: Awaited<ReturnType<typeof createPluginInputsFixture>>;
beforeEach(async () => {
  f = await createPluginInputsFixture();
});
afterEach(() => f.cleanup());

interface Violation {
  readonly rule: string;
  readonly reason?: string;
  readonly severity: string;
  readonly line?: number;
  readonly path: readonly (string | number)[];
  readonly message: string;
  readonly suggestion?: string;
}

/** Lints the app through the CLI and returns what it says about event input. */
const lint = async (steps: string, extra = "") => {
  await writeFile(
    join(f.app, ".lando.yml"),
    `name: plugin-inputs\nservices:\n  web:\n    type: nginx\n${extra}events:\n  post-start:\n${steps}`,
  );
  const { code, stdout, stderr } = await f.invoke(["app:config:lint", "--format=json"]);
  const envelope = JSON.parse(stdout === "" ? stderr : stdout);
  const violations: readonly Violation[] =
    envelope.result?.violations ?? envelope.error?.details?.violations ?? [];
  return {
    code,
    findings: violations
      .filter(({ rule }) => rule === "landofile.event")
      .map(({ path, reason, severity, line, message, suggestion }) => ({
        at: path.slice(2).join("."),
        reason,
        severity,
        line,
        message,
        suggestion,
      })),
  };
};

const brief = ({ findings }: Awaited<ReturnType<typeof lint>>) =>
  findings.map(({ at, reason, line }) => [at, reason, line]);

test("reports the unknown flag and the missing file of a db:import step", async () => {
  const { code, findings } = await lint(
    "    - command: db:import\n      flags:\n        yes: true\n        nope: true\n",
  );
  expect(code).not.toBe(0);
  expect(findings).toEqual([
    {
      at: "0.flags.nope",
      reason: "unknown-input",
      severity: "error",
      line: 10,
      message: "events.post-start[0].flags.nope: Unknown flag nope for db:import.",
      suggestion: expect.stringContaining("Remove nope, or use one of: "),
    },
    {
      at: "0.args.file",
      reason: "missing-input",
      severity: "error",
      line: 7,
      message: "events.post-start[0].args.file: Missing required argument file for db:import.",
      suggestion: "Provide file.",
    },
  ]);
});

test("reports each kind of bad input at its field and names the close flag", async () => {
  const result = await lint(`    - command: apps:list
      flags:
        sttus: [active]
    - command: apps:list
      flags:
        status: active
    - command: apps:list
      flags:
        status: [actve]
    - command: apps:list
      raw: [extra]
    - command: meta:recipes:describe
`);
  expect(brief(result)).toEqual([
    ["0.flags.sttus", "unknown-input", 9],
    ["1.flags.status", "input-type", 12],
    ["2.flags.status", "input-option", 15],
    ["3.raw", "raw-input", 17],
    ["4.args.ref", "missing-input", 18],
  ]);
  expect(result.findings[0]?.suggestion).toBe('Did you mean "status"?');
  expect(result.findings[2]?.suggestion).toStartWith('Did you mean "active"?');
});

test("leaves alone a value it cannot read, but still checks the rest of the step", async () => {
  const result = await lint(`    - command: apps:list
      flags:
        status: "{{ event.app.id }}"
    - command: meta:recipes:describe
      args:
        ref: "{{ event.app.id }}"
    - command: apps:list
      flags:
        status: "{{ event.app.id }}"
        nope: true
`);
  expect(brief(result)).toEqual([["2.flags.nope", "unknown-input", 16]]);
});

test("does not judge a flag its command parses itself", async () => {
  // The command's own parser refuses -1, and lint never loads the command to ask.
  expect(
    brief(
      await lint(
        "    - command: db:snapshots:prune\n      flags:\n        yes: true\n        keep-latest: -1\n",
      ),
    ),
  ).toEqual([]);
});

test("checks a task's own input like the run does", async () => {
  const tooling = `tooling:
  deploy:
    service: web
    cmd: make
    flags:
      env:
        choices: [dev, prod]
`;
  const result = await lint(
    `    - command: app:deploy
      flags:
        evn: prod
    - command: app:deploy
      flags:
        env: prod
    - command: app:deploy
      flags:
        env: "{{ event.app.id }}"
`,
    tooling,
  );
  expect(result.findings).toMatchObject([
    { at: "0.flags.evn", reason: "unknown-input", severity: "error", suggestion: 'Did you mean "env"?' },
  ]);
});

const dump = commandModule({
  "fx:dump": `
    flags: { level: { type: "string", required: true, options: ["low", "high"] } },
    args: { file: { type: "string" } },`,
});

test("checks an installed plugin's command once its inputs are recorded, without loading it", async () => {
  const path = await f.install("user", "@example/fx", [{ id: "fx:dump" }], dump);
  const step = "    - command: fx:dump\n      flags:\n        levle: low\n";
  // Nothing has recorded what fx:dump accepts.
  expect(brief(await lint(step))).toEqual([]);
  expect(await f.storedFiles()).toEqual([]);

  await f.invoke(["fx:dump", "--help"]);
  const recorded = await lint(step);
  expect(brief(recorded)).toEqual([
    ["0.flags.levle", "unknown-input", 9],
    ["0.flags.level", "missing-input", 8],
  ]);
  // The record can be older than what the command accepts now, so it never fails the lint.
  expect(recorded.code).toBe(0);
  expect(recorded.findings.map(({ severity }) => severity)).toEqual(["warning", "warning"]);
  expect(brief(await lint("    - command: fx:dump\n      flags:\n        level: low\n"))).toEqual([]);

  // Editing the plugin makes the record stale, so nothing is reported until the next load.
  await appendFile(join(path, "index.ts"), "\nexport const edited = true;\n");
  expect(brief(await lint(step))).toEqual([]);
});

test("does not call an input missing when its command has a default that is not recorded", async () => {
  await f.install(
    "user",
    "@example/fx",
    [{ id: "fx:login" }],
    commandModule({
      "fx:login": `flags: { key: { type: "string", required: true, sensitive: true, default: "hunter2" } },`,
    }),
  );
  await f.invoke(["fx:login", "--help"]);
  expect(brief(await lint("    - command: fx:login\n      flags:\n        nope: x\n"))).toEqual([
    ["0.flags.nope", "unknown-input", 9],
  ]);
});

test("checks a built-in command by its own inputs when a plugin declares the same id", async () => {
  await f.install("user", "@example/fx", [{ id: "apps:list" }], commandModule({ "apps:list": "" }));
  expect(brief(await lint("    - command: apps:list\n      flags:\n        status: active\n"))).toEqual([
    ["0.flags.status", "input-type", 9],
  ]);
});

test("a plugin's own format flag is checked by the plugin's declaration", async () => {
  await f.install(
    "user",
    "@example/fx",
    [{ id: "fx:own" }, { id: "fx:none" }],
    commandModule({
      "fx:own": `flags: { format: { type: "string", options: ["sql", "gzip"] } },`,
      "fx:none": "",
    }),
  );
  await f.invoke(["fx:own", "--help"]);
  await f.invoke(["fx:none", "--help"]);
  expect(
    brief(
      await lint(
        "    - command: fx:own\n      flags:\n        format: gzip\n    - command: fx:own\n      flags:\n        format: json\n    - command: fx:none\n      flags:\n        format: json\n",
      ),
    ),
  ).toEqual([
    ["1.flags.format", "input-option", 12],
    ["2.flags.format", "unknown-input", 15],
  ]);
});

test("warns, and says so, when a recorded default came from the environment", async () => {
  await f.install(
    "user",
    "@example/fx",
    [{ id: "fx:up" }],
    commandModule({
      "fx:up": `flags: { region: { type: "string", required: true, default: process.env.FX_TEST_REGION } },`,
    }),
  );
  await f.invoke(["fx:up", "--help"]);
  const { code, findings } = await lint("    - command: fx:up\n");
  expect(code).toBe(0);
  expect(findings).toMatchObject([
    {
      at: "0.flags.region",
      reason: "missing-input",
      severity: "warning",
      message:
        "events.post-start[0].flags.region: Missing required flag region for fx:up. Checked against what Lando last saw of fx:up.",
      suggestion: "Provide region.",
    },
  ]);
});

const sharedFlags = (name: string) => `export const flags = { ${name}: { type: "string" } };`;
const hello = "tooling:\n  hello:\n    service: :host\n    cmd: echo hello\n";

test.each([
  ["accepts", "fresh"],
  ["refuses", "old"],
])("an event run that %s its input refreshes the record", async (outcome, flag) => {
  // The plugin's own files, and so its identity, stay the same.
  const shared = join(f.pluginsRoots.user, "shared.ts");
  await f.install(
    "user",
    "@example/fx",
    [{ id: "fx:up" }],
    commandModule({ "fx:up": "flags," }, `import { flags } from "../shared.ts";`),
  );
  await writeFile(shared, sharedFlags("old"));
  await f.invoke(["fx:up", "--help"]);
  await writeFile(shared, sharedFlags("fresh"));
  const step = `    - command: fx:up\n      flags:\n        ${flag}: x\n`;
  const stale = await lint(step);

  // A real event run that needs no container.
  await writeFile(join(f.app, ".lando.yml"), `name: plugin-inputs\n${hello}events:\n  post-hello:\n${step}`);
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dirname, "../../bin/lando.ts"), "hello", "--trust-project"],
    { cwd: f.app, env: f.env, stdout: "pipe", stderr: "pipe" },
  );
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const wrong = [expect.objectContaining({ reason: "unknown-input", severity: "warning" })];
  if (outcome === "accepts") {
    expect(code, stderr).toBe(0);
    expect([stale.findings, (await lint(step)).findings]).toEqual([wrong, []]);
  } else {
    expect(`${stdout}${stderr}`).toContain("Unknown flag old for fx:up.");
    expect([stale.findings, (await lint(step)).findings]).toEqual([[], wrong]);
  }
});
