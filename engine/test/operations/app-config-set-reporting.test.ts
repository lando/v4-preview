import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitLandofileYaml } from "@lando/sdk/landofile";
import { Effect } from "effect";
import { appConfigSet } from "../../src/operations/app-config-write.ts";
import { appConfigWarningFixture, php } from "./app-config-warning-fixture.ts";

let root = "";
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lando-set-reporting-")));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const { file, seed, warned } = appConfigWarningFixture(() => root);

test("a saved file-sourced service type is not disclosed by lint findings", async () => {
  await seed(php);
  const { value, warnings } = await Effect.runPromise(
    warned(appConfigSet({ cwd: root, key: "services.app.type", value: "quiet-canary", redactValue: true })),
  );
  expect(value).toMatchObject({ changed: true });
  expect(value).not.toHaveProperty("value");
  expect(warnings).toMatchObject([{ code: "LANDO_CONFIG_LINT_FINDINGS", context: { severity: "error" } }]);
  expect(JSON.stringify(warnings)).not.toContain("quiet-canary");
  expect(Bun.YAML.parse(await file().text())).toHaveProperty("services.app.type", "quiet-canary");
});

test.each([
  { entry: "imgae: invalid", path: ["services", "web", "imgae"], repair: "image" },
  {
    entry: "depends_on: [{service: web}]",
    path: ["services", "web", "depends_on", 0],
    repair: "depends_on",
  },
])("a file-sourced preview retains independent repair advice for $entry", async ({ entry, path, repair }) => {
  const original = `name: findings\nservices:\n  web:\n    type: node:22\n    ${entry}\n`;
  await Bun.write(file(), original);
  const options = { cwd: root, key: "x-other", value: "private-canary", dryRun: true };
  const positional = await Effect.runPromise(warned(appConfigSet(options)));
  const { warnings } = await Effect.runPromise(warned(appConfigSet({ ...options, redactValue: true })));
  expect(positional.warnings).toMatchObject([
    {
      code: "LANDO_CONFIG_PREEXISTING_ISSUES",
      issues: [{ path, suggestion: expect.stringContaining(repair) }],
    },
  ]);
  expect(warnings).toEqual(positional.warnings);
  expect(JSON.stringify(warnings)).not.toContain("private-canary");
  expect(await file().text()).toBe(original);
});

test.each([
  { mode: "unrelated preview", key: "x-other", dryRun: true, changed: true },
  { mode: "rename preview", key: "services.web.schedule[0].name", dryRun: true, changed: true },
  { mode: "rename write", key: "services.web.schedule[0].name", dryRun: false, changed: true },
  { mode: "rename no-op", key: "services.web.schedule[0].name", dryRun: false, changed: false },
])(
  "$mode retains named-entry typo advice without exposing the selector",
  async ({ key, dryRun, changed }) => {
    const suppliedName = "new-private-name";
    const entry = {
      name: changed ? "report" : suppliedName,
      every: "@hourly",
      run: "echo report",
      evrey: "@daily",
    };
    const document = {
      name: "findings",
      services: { web: { type: "node:22", port: 3000, schedule: [entry] } },
    };
    const original = emitLandofileYaml(document);
    await Bun.write(file(), original);
    const options = { cwd: root, key, value: suppliedName };
    const positional = await Effect.runPromise(warned(appConfigSet({ ...options, dryRun: true })));
    const code = "LANDO_CONFIG_PREEXISTING_ISSUES";
    const ordinary = positional.warnings.find((warning) => warning.code === code)?.issues?.[0];
    const path = ["services", "web", "schedule", 0, "evrey"];
    expect(ordinary).toMatchObject({ path, suggestion: expect.stringContaining('"every"') });

    const { value, warnings } = await Effect.runPromise(
      warned(appConfigSet({ ...options, dryRun, redactValue: true })),
    );
    const issue = warnings.find((warning) => warning.code === code)?.issues?.[0];
    expect(value.changed).toBe(changed);
    expect(issue).toMatchObject({ path, suggestion: ordinary?.suggestion });
    expect(issue).not.toHaveProperty("displayPath");
    expect(JSON.stringify(warnings)).not.toMatch(/new-private-name|\[name=report\]/u);
    const saved = await file().text();
    if (dryRun || !changed) expect(saved).toBe(original);
    else
      expect(Bun.YAML.parse(saved)).toEqual({
        ...document,
        services: { web: { ...document.services.web, schedule: [{ ...entry, name: suppliedName }] } },
      });
  },
);

test.each([
  { mode: "write", stored: "report", dryRun: false, redactValue: true, changed: true },
  { mode: "preview", stored: "report", dryRun: true, redactValue: true, changed: true },
  { mode: "no-op", stored: "newcanary", dryRun: false, redactValue: true, changed: false },
  { mode: "dry no-op", stored: "newcanary", dryRun: true, redactValue: true, changed: false },
  { mode: "positional", stored: "report", dryRun: false, redactValue: false, changed: true },
])(
  "a $mode schedule rename reports pre-existing cron issues at a safe path",
  async ({ stored, dryRun, redactValue, changed }) => {
    await seed(`  web:
    type: node:22
    port: 3000
    schedule:
      - name: backup
        every: "@hourly"
        run: echo backup
      - name: ${stored}
        every: invalid
        run: echo report
`);
    const { value, warnings } = await Effect.runPromise(
      warned(
        appConfigSet({
          cwd: root,
          key: "services.web.schedule[1].name",
          value: "newcanary",
          dryRun,
          redactValue,
        }),
      ),
    );
    const warning = warnings.find(({ code }) => code === "LANDO_CONFIG_PREEXISTING_ISSUES");
    const path = ["services", "web", "schedule", 1, "every"];
    expect(value.changed).toBe(changed);
    expect(warning).toMatchObject({
      issues: [
        {
          path,
          source: { file: file().name, layer: "canonical", path },
          kind: "value",
          suggestion: expect.stringContaining(
            redactValue ? "services.web.schedule[1].every" : "services.web.schedule[name=newcanary].every",
          ),
        },
      ],
    });
    if (redactValue) expect(JSON.stringify(warning)).not.toContain("newcanary");
  },
);

test.each([false, true])("safe paths keep lint warnings scoped (file=%s)", async (redactValue) => {
  await Bun.write(
    file(),
    `name: findings\nx-ini: &defaults\n  memory_limit: 128M\nservices:\n${php}    ini:\n      <<: *defaults\n      upload_max_filesize: 256M\n`,
  );
  const { value, warnings } = await Effect.runPromise(
    warned(
      appConfigSet({ cwd: root, key: "x-ini", value: "{memory_limit: 256M}", type: "yaml", redactValue }),
    ),
  );
  expect(value.affectedPaths).toEqual(["x-ini", "services.app.ini"]);
  expect(warnings).toEqual([]);
});
