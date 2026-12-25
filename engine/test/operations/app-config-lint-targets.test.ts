import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PluginManifest, PluginName, formatValidationIssuePath } from "@lando/sdk/schema";
import { PluginRegistry } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";

/** The registry plus a plugin that declares one command and fails the test if anything loads it. */
const registryLayer = Layer.effect(
  PluginRegistry,
  Effect.map(PluginRegistry, (registry) =>
    PluginRegistry.of({
      ...registry,
      list: Effect.map(registry.list, (manifests) => [
        ...manifests,
        Schema.decodeUnknownSync(PluginManifest)({
          name: PluginName.make("@lando/target-lint-test"),
          version: "1.0.0",
          api: 4,
          contributes: {
            commands: [
              { id: "fixture:export", summary: "Export fixture data." },
              { id: "fixture:wipe", summary: "Wipe fixture data.", destructive: true },
              { id: "fixture:trim", summary: "Trim fixture data.", destructive: "when-needed" },
            ],
          },
        }),
        // The first plugin to declare an id keeps it, so this policy never applies.
        Schema.decodeUnknownSync(PluginManifest)({
          name: PluginName.make("@lando/target-lint-shadowed"),
          version: "1.0.0",
          api: 4,
          contributes: {
            commands: [{ id: "fixture:export", summary: "Export fixture data.", destructive: true }],
          },
        }),
      ]),
    }),
  ),
).pipe(Layer.provide(PluginRegistryLayer.layer));

const REASONS = new Set([
  "unknown-service",
  "unknown-task",
  "unknown-command",
  "disabled-task",
  "refused-command",
  "needs-yes",
  "unknown-input",
  "missing-input",
  "input-type",
  "input-option",
  "raw-input",
]);

const lint = async (files: Readonly<Record<string, string>>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-targets-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), content);
    }
    const result = await Effect.runPromise(appConfigLint({ cwd: root }).pipe(Effect.provide(registryLayer)));
    const targets = result.violations.filter(({ reason }) => reason !== undefined && REASONS.has(reason));
    return {
      root,
      result,
      targets,
      summary: targets.map(({ path, reason, severity, line }) => [
        formatValidationIssuePath(path),
        reason,
        severity,
        line,
      ]),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const WEB = "name: targets\nservices:\n  web:\n    type: nginx\n";

test("reports every event step whose literal target a run would refuse, at its line", async () => {
  // Given
  const { summary, targets, result } = await lint({
    ".lando.yml": `${WEB}tooling:
  build:
    service: web
    cmd: make
  off:
    service: web
    cmd: make
    disabled: true
  wipe:
    service: web
    cmd: rm -rf data
    destructive: true
events:
  post-start:
    - service: wbe
      cmd: echo one
    - task: biuld
    - command: start
    - command: app:biuld
    - task: "off"
    - command: app:off
    - task: wipe
    - command: app:wipe
      flags:
        yes: false
`,
  });
  // Then
  expect(result.valid).toBe(false);
  expect(result.skipped).toBeUndefined();
  expect(summary).toEqual([
    ["events.post-start[0].service", "unknown-service", "error", 19],
    ["events.post-start[1].task", "unknown-task", "error", 21],
    ["events.post-start[2].command", "unknown-command", "error", 22],
    ["events.post-start[3].command", "unknown-command", "error", 23],
    ["events.post-start[4].task", "disabled-task", "error", 24],
    ["events.post-start[5].command", "disabled-task", "error", 25],
    ["events.post-start[6].task", "needs-yes", "error", 26],
    ["events.post-start[7].command", "needs-yes", "error", 27],
  ]);
  expect(targets.map(({ rule }) => rule)).toEqual(Array(8).fill("landofile.event"));
  expect(targets[0]).toMatchObject({
    message: "events.post-start[0].service names service wbe, but this app has no such service.",
    suggestion: 'Did you mean "web"? Change events.post-start[0].service to one of: web.',
  });
  expect(targets[1]?.suggestion).toBe('Did you mean "build"?');
  expect(targets[2]?.suggestion).toBe('Did you mean "app:start"?');
  expect(targets[3]?.suggestion).toBe('Did you mean "app:build"?');
});

test("an ignored failure is a warning only where the run ignores it", async () => {
  const { summary, targets, result } = await lint({
    ".lando.yml": `${WEB}events:
  post-start:
    - service: wbe
      cmd: echo one
      ignoreError: true
    - task: biuld
      ignoreError: true
  pre-stop:
    - service: wbe
      cmd: echo one
      ignoreError: true
`,
  });
  expect(result.valid).toBe(true);
  expect(summary).toEqual([
    ["events.post-start[0].service", "unknown-service", "warning", 7],
    ["events.post-start[1].task", "unknown-task", "warning", 10],
    ["events.pre-stop[0].service", "unknown-service", "warning", 13],
  ]);
  expect(targets.map(({ message }) => message)).toEqual([
    "events.post-start[0].service names service wbe, but this app has no such service. `ignoreError: true` hides the failure.",
    "events.post-start[1].task names task biuld, but this app has no such task. `ignoreError: true` hides the failure.",
    "events.pre-stop[0].service names service wbe, but this app has no such service. Lando skips the step with a warning.",
  ]);
});

test("a task service that only ignored event steps use is a warning", async () => {
  const lintBuild = async (steps: string, extra = "") =>
    (
      await lint({
        ".lando.yml": `${WEB}toolingDefaults:
  service: wbe
tooling:
  build:
    cmds:
      - cmd: make
        service: web
${extra}events:
  pre-build:
${steps}`,
      })
    ).targets.map(({ severity, message }) => [severity, message]);
  const bad = "toolingDefaults.service names service wbe, but this app has no such service.";
  const ignored = "    - cmd: echo one\n      ignoreError: true\n";
  expect(await lintBuild(ignored)).toEqual([
    ["warning", `${bad} Only event steps with \`ignoreError: true\` use it, so the failure is hidden.`],
  ]);
  expect(await lintBuild(`${ignored}    - echo two\n`)).toEqual([["error", bad]]);
  expect(await lintBuild("    - cmd: echo one\n      if: false\n")).toEqual([]);
  // Another task that inherits the same value fails outright, so the shared finding is an error.
  expect(await lintBuild(ignored, "  other:\n    cmd: make\n")).toEqual([["error", bad]]);
});

test("accepts every target a run accepts", async () => {
  // Given
  const { targets, result } = await lint({
    ".lando/scripts/report.bun.sh": "# ---\n# summary: Report\n# ---\necho hi\n",
    ".lando/scripts/clean.bun.sh": "# ---\n# summary: Clean\n# destructive: true\n# ---\necho hi\n",
    ".lando.yml": `${WEB}tooling:
  build:
    service: ":svc"
    flags:
      svc:
        default: web
    vars:
      SHA:
        sh: git rev-parse HEAD
        service: ":host"
    cmd: make {{ vars.SHA }}
  templated:
    service: "{{ flags.where }}"
    flags:
      where:
        default: web
    cmd: make
  wipe:
    service: web
    cmd: rm -rf data
    destructive: true
  unused:
    service: nowhere
    cmds:
      - cmd: make
        service: web
  "off":
    service: nowhere
    cmd: make
    disabled: true
events:
  post-start:
    - echo primary
    - service: ":host"
      cmd: echo host
    - service: "{{ event.app.id }}"
      cmd: echo templated
    - task: build
    - task: report
    - command: app:report
    - command: app:cache:refresh
    - command: fixture:export
    - task: wipe
      flags:
        yes: true
    - command: app:wipe
      flags:
        yes: true
    - command: app:clean
      flags:
        yes: true
    - service: nowhere
      cmd: echo never
      if: false
    - service: nowhere
      cmd: echo never
      for: []
  pre-off:
    - task: nowhere
`,
  });
  // Then
  expect(targets).toEqual([]);
  expect(result.skipped).toBeUndefined();
});

test("reports the commands no event step can run, even in a step that never runs", async () => {
  const { summary, targets } = await lint({
    ".lando.yml": `${WEB}events:
  post-start:
    - command: db:creds:apply
      flags:
        yes: true
    - command: meta:setup
    - command: meta:events:follow
      if: false
`,
  });
  expect(summary).toEqual([
    ["events.post-start[0].command", "refused-command", "error", 7],
    ["events.post-start[1].command", "refused-command", "error", 10],
    ["events.post-start[2].command", "refused-command", "error", 11],
  ]);
  expect(targets[0]).toMatchObject({
    rule: "landofile.event",
    message:
      "events.post-start[0].command names command db:creds:apply, which an event step cannot run. Database credential changes cannot run from a Landofile event step.",
    suggestion:
      "Remove this event step. Run `lando db:creds:apply` directly from the app directory while the database is running.",
  });
  expect(targets[1]?.suggestion).toBe("Run `lando setup` through the native CLI.");
});

test("a command that always asks needs approval, wherever it comes from", async () => {
  const { summary, targets } = await lint({
    ".lando.yml": `${WEB}tooling:
  build:
    service: web
    cmd: make
events:
  post-build:
    - command: app:rebuild
    - command: app:destroy
      flags:
        yes: false
    - command: fixture:wipe
    - command: app:rebuild
      flags:
        yes: true
    - command: fixture:wipe
      flags:
        yes: true
    - command: app:rebuild
      if: false
    - command: app:storage:prune
    - command: fixture:trim
    - command: meta:global:disable
`,
  });
  expect(summary).toEqual([
    ["events.post-build[0].command", "needs-yes", "error", 11],
    ["events.post-build[1].command", "needs-yes", "error", 12],
    ["events.post-build[2].command", "needs-yes", "error", 15],
  ]);
  expect(targets[0]).toMatchObject({
    message:
      "events.post-build[0].command runs app:rebuild, which is destructive, without approving it, so the step fails.",
    suggestion: "Set flags.yes to true on this step to approve it.",
  });
});

/** The lifecycle commands every run of the event refuses; every other pair can work. */
const REENTERS: Record<string, string[]> = {
  "pre-init": ["app:start", "app:restart", "app:rebuild"],
  "post-init": ["app:start", "app:restart", "app:rebuild"],
  "pre-start": ["app:start", "app:restart", "app:rebuild"],
  "post-start": ["app:start", "app:restart", "app:rebuild"],
  "pre-stop": ["app:stop", "app:restart", "app:rebuild", "app:destroy"],
  "post-stop": [],
  "pre-restart": ["app:restart"],
  "post-restart": ["app:restart"],
  "pre-rebuild": ["app:rebuild"],
  "post-rebuild": ["app:rebuild"],
  "pre-destroy": ["app:destroy"],
  "post-destroy": [],
};
const LIFECYCLE = ["app:start", "app:stop", "app:restart", "app:rebuild", "app:destroy"];

test("reports each lifecycle command that would start the event it runs in again", async () => {
  // Given every lifecycle command, approved, in every lifecycle event
  const step = (command: string) =>
    `    - command: ${command}\n${/rebuild|destroy/u.test(command) ? "      flags:\n        yes: true\n" : ""}`;
  const { targets } = await lint({
    ".lando.yml": `${WEB}events:\n${Object.keys(REENTERS)
      .map((event) => `  ${event}:\n${LIFECYCLE.map(step).join("")}`)
      .join("")}`,
  });
  // Then
  expect(targets.every(({ reason }) => reason === "refused-command")).toBe(true);
  const reported = (event: string) =>
    targets.flatMap(({ path }) => (path[1] === event ? [LIFECYCLE[Number(path[2])] ?? ""] : []));
  expect(Object.fromEntries(Object.keys(REENTERS).map((event) => [event, reported(event)]))).toEqual(
    REENTERS,
  );
  expect(targets.find(({ path }) => path[1] === "post-start")).toMatchObject({
    message: "events.post-start[0].command runs app:start, which starts post-start again, so the step fails.",
    suggestion: "Remove the lifecycle command cycle or call a non-lifecycle command from this event.",
  });
});

test("reads a step's flags before saying a command starts its event again", async () => {
  const { summary } = await lint({
    ".lando.yml": `${WEB}tooling:
  build:
    service: web
    cmd: make
events:
  post-start:
    - command: app:restart
      flags:
        service:
          - web
    - command: app:start
      flags:
        service:
          - web
    - command: app:storage:reset
      flags:
        yes: true
        service:
          - web
  pre-stop:
    - command: app:destroy
      flags:
        yes: true
        root: ../other
  pre-build:
    - command: app:build
    - command: fixture:export
`,
  });
  expect(summary).toEqual([
    ["events.post-start[1].command", "refused-command", "error", 15],
    ["events.post-start[2].command", "refused-command", "error", 19],
    ["events.pre-build[0].command", "refused-command", "error", 30],
  ]);
});

test("a script answers to its id in a task step", async () => {
  const script = (key: string) => `# ---\n# summary: Script\n${key}# ---\necho hi\n`;
  const { summary, targets } = await lint({
    ".lando/scripts/hello.bun.sh": script(""),
    ".lando/scripts/clean.bun.sh": script("# destructive: true\n"),
    ".lando/scripts/parked.bun.sh": script("# disabled: true\n"),
    ".lando.yml": `${WEB}tooling:
  build:
    service: web
    cmd: make
events:
  post-start:
    - task: app:hello
    - task: app:clean
    - task: app:parked
    - task: app:build
`,
  });
  expect(summary).toEqual([
    ["events.post-start[1].task", "needs-yes", "error", 12],
    ["events.post-start[2].task", "disabled-task", "error", 13],
    ["events.post-start[3].task", "unknown-task", "error", 14],
  ]);
  expect(targets[1]?.message).toBe(
    "events.post-start[2].task runs script parked, which is disabled, so the step fails.",
  );
  expect(targets[2]?.suggestion).toBe('Did you mean "build"?');
});

test("a destructive script needs approval like a destructive task", async () => {
  const { targets } = await lint({
    ".lando/scripts/clean.bun.sh": "# ---\n# summary: Clean\n# destructive: true\n# ---\necho hi\n",
    ".lando.yml": `${WEB}events:\n  post-start:\n    - task: clean\n`,
  });
  expect(targets).toMatchObject([
    {
      reason: "needs-yes",
      message:
        "events.post-start[0].task runs script clean, which is marked destructive: true, without approving it, so the step fails.",
      suggestion: "Set flags.yes to true on this step to approve it.",
    },
  ]);
});

test("reports each tooling service value a run would refuse, once and where it was written", async () => {
  // Given
  const { summary, targets, root } = await lint({
    ".lando.yml": `${WEB}toolingDefaults:
  service: shared
tooling:
  one:
    cmd: make
  two:
    cmd: make
  own:
    service: nope
    vars:
      SHA:
        sh: git rev-parse HEAD
        service: varsvc
    cmds:
      - make
      - cmd: make
        service: stepsvc
`,
  });
  // Then
  expect(targets.map(({ rule }) => rule)).toEqual(Array(4).fill("landofile.tooling"));
  expect([...summary].sort()).toEqual([
    ["tooling.own.cmds[1].service", "unknown-service", "error", 21],
    ["tooling.own.service", "unknown-service", "error", 13],
    ["tooling.own.vars.SHA.service", "unknown-service", "error", 17],
    ["toolingDefaults.service", "unknown-service", "error", 6],
  ]);
  expect(targets.find(({ path }) => path[0] === "toolingDefaults")?.source).toMatchObject({
    file: join(root, ".lando.yml"),
    path: ["toolingDefaults", "service"],
  });
});

test("points at the file that wrote the target", async () => {
  const { targets, root } = await lint({
    ".lando.yml": `${WEB}tooling:\n  build:\n    service: web\n    cmd: make\n`,
    ".lando.local.yml": "tooling:\n  build:\n    service: nope\n",
  });
  expect(targets).toMatchObject([
    {
      path: ["tooling", "build", "service"],
      line: 3,
      source: { file: join(root, ".lando.local.yml"), layer: "local" },
    },
  ]);
});

test("names the switched-off variant that defines the missing service or task", async () => {
  // Given
  const { targets } = await lint({
    ".lando.yml": `${WEB}variants:
  - when: "{{ boolean(default(env.LANDO_TARGET_TEST_UNSET, '0')) }}"
    config:
      services:
        search:
          type: nginx
      tooling:
        reindex:
          service: web
          cmd: make
events:
  post-start:
    - service: search
      cmd: echo hi
    - task: reindex
`,
  });
  // Then
  expect(targets.map(({ reason }) => reason)).toEqual(["unknown-service", "unknown-task"]);
  expect(targets[0]?.message).toContain("variants[0], which defines it, is off");
  expect(targets[1]?.message).toContain("A variant that defines it is off.");
});

test("a service another plugin's app feature adds is known", async () => {
  // Given a schedule, whose sidecar service no Landofile key names
  const landofile = `name: targets
services:
  web:
    type: nginx
    schedule:
      - name: tick
        every: "@daily"
        run: echo tick
`;
  const planned = await lint({ ".lando.yml": landofile });
  expect(planned.result.violations.filter(({ severity }) => severity === "error")).toEqual([]);
  // When a step names that sidecar
  const { targets, result } = await lint({
    ".lando.yml": `${landofile}events:\n  post-start:\n    - service: web-schedule\n      cmd: echo hi\n`,
  });
  // Then
  expect(result.skipped).toBeUndefined();
  expect(targets).toEqual([]);
});

test("without a plan, a missing service is a warning that says what was not checked", async () => {
  // Given an unrelated error that stops final planning, beside a service whose type is unknown
  const { targets, summary } = await lint({
    ".lando.yml": `name: targets
services:
  web:
    type: nginx
  other:
    type: no-such-type
events:
  post-start:
    - service: nope
      cmd: echo hi
    - service: other
      cmd: echo hi
    - task: maybe-contributed
    - command: app:maybe-contributed
    - command: start
`,
  });
  // Then the unresolved service still counts as known, and its tasks may exist
  expect(summary).toEqual([
    ["events.post-start[0].service", "unknown-service", "warning", 9],
    ["events.post-start[4].command", "unknown-command", "error", 15],
  ]);
  expect(targets[0]?.message).toEndWith(
    "Final planning did not run, so Lando couldn't check services that plugins add.",
  );
});

test("warns about two wildcard routes that can both answer a host, and names both", async () => {
  // Given
  const { result, root } = await lint({
    ".lando.yml": `name: ties
services:
  web:
    type: nginx
    routes:
      - hostname: "*.ties.lndo.site"
        scheme: both
  docs:
    type: nginx
    routes:
      - exact.ties.lndo.site
      - hostname: "docs-*.ties.lndo.site"
        scheme: both
`,
  });
  // Then
  expect(result.valid).toBe(true);
  expect(result.violations.filter(({ rule }) => rule === "landofile.route")).toEqual([
    expect.objectContaining({
      reason: "wildcard-tie",
      severity: "warning",
      path: ["services", "web", "routes", 0],
      line: 6,
      message:
        "Routes *.ties.lndo.site (service web) and docs-*.ties.lndo.site (service docs) match some of the same hosts, and Lando has no rule that picks one, so either can answer.",
      related: [
        {
          path: ["services", "docs", "routes", 1],
          source: expect.objectContaining({ file: join(root, ".lando.yml") }),
        },
      ],
    }),
  ]);
});
