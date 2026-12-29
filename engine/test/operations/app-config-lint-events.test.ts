import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";

test("events can preview app destruction but cannot target another worktree, even in a preview", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-destroy-preview-"));
  try {
    await writeFile(
      join(root, ".lando.yml"),
      `name: events
events:
  pre-stop:
    - lando: app:destroy
      flags: { dry-run: true }
    - lando: app:destroy
      flags: { dry-run: false }
  post-start:
    - lando: app:destroy
      flags: { dry-run: true }
    - lando: app:destroy
      flags: { dry-run: true, force: true }
    - lando: app:destroy
    - lando: app:worktree:destroy
      args: { name: sibling }
      flags: { dry-run: true }
    - lando: app:worktree:destroy
      flags: { dry-run: true }
    - lando: app:worktree:destroy
      args: { name: sibling }
      flags: { dry-run: false, yes: true }
`,
    );
    const { violations } = await Effect.runPromise(
      appConfigLint({ cwd: root }).pipe(Effect.provide(PluginRegistryLayer.layer)),
    );
    const findings = violations.filter(({ rule }) => rule === "landofile.event");
    expect(findings.map(({ path, reason }) => [path.slice(1, 3), reason])).toEqual([
      [["post-start", 1], "unknown-input"],
      [["post-start", 2], "needs-yes"],
      [["post-start", 3], "refused-command"],
      [["post-start", 4], "refused-command"],
      [["post-start", 5], "refused-command"],
      [["pre-stop", 1], "refused-command"],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports unknown events alongside resolved route findings", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-lint-event-route-"));
  try {
    await writeFile(
      join(root, ".lando.yml"),
      'name: events\nservices:\n  web:\n    type: nginx\n    routes:\n      - hostname: "{{ app.name }}.lndo.site:8080"\nevents:\n  pre-nope: [echo hi]\n',
    );
    // When
    const result = await Effect.runPromise(
      appConfigLint({ cwd: root }).pipe(Effect.provide(PluginRegistryLayer.layer)),
    );
    // Then
    expect(result.valid).toBe(false);
    expect(result.violations.map(({ rule, path }) => ({ rule, path }))).toEqual([
      { rule: "landofile.route", path: ["services", "web", "routes", 0, "hostname"] },
      { rule: "landofile.event", path: ["events", "pre-nope"] },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports every unknown event and suggests a close spelling", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-lint-event-typo-"));
  try {
    await writeFile(
      join(root, ".lando.yml"),
      "name: events\nevents:\n  pre-strat: [echo hi]\n  post-nope: [echo hi]\n",
    );
    // When
    const result = await Effect.runPromise(
      appConfigLint({ cwd: root }).pipe(Effect.provide(PluginRegistryLayer.layer)),
    );
    // Then
    expect(result.valid).toBe(false);
    expect(result.violations.map(({ rule, path }) => ({ rule, path }))).toEqual([
      { rule: "landofile.event", path: ["events", "pre-strat"] },
      { rule: "landofile.event", path: ["events", "post-nope"] },
    ]);
    expect(result.violations[0]?.suggestion).toBe('Did you mean "pre-start"?');
    expect(result.violations[1]?.suggestion).toStartWith("Use one of: ");
    expect(result.violations[0]?.source).toMatchObject({
      file: join(root, ".lando.yml"),
      layer: "canonical",
      path: ["events", "pre-strat"],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("defers unknown event checks while a service cannot resolve", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-lint-event-unavailable-"));
  try {
    await writeFile(
      join(root, ".lando.yml"),
      "name: events\nservices:\n  web:\n    type: nonexistent-service\nevents:\n  pre-nope: [echo hi]\n",
    );
    // When
    const result = await Effect.runPromise(
      appConfigLint({ cwd: root }).pipe(Effect.provide(PluginRegistryLayer.layer)),
    );
    // Then
    expect(result.valid).toBe(false);
    expect(result.violations.map(({ rule }) => rule)).toEqual(["landofile.service"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("accepts remote sync hooks and rejects tasks whose brackets bind reserved events", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-lint-event-collision-"));
  try {
    await writeFile(
      join(root, ".lando.yml"),
      "name: events\ntooling:\n  start:\n    service: ':host'\n    cmd: echo start\n  pull:\n    service: ':host'\n    cmd: echo pull\nevents:\n  post-pull: [echo pulled]\n  post-code-sync: [echo synced]\n",
    );
    // When
    const result = await Effect.runPromise(
      appConfigLint({ cwd: root }).pipe(Effect.provide(PluginRegistryLayer.layer)),
    );
    // Then
    expect(result.valid).toBe(false);
    const toolingFindings = result.violations.filter(({ rule }) => rule !== "landofile.host-access");
    expect(toolingFindings.map(({ rule, path, message }) => ({ rule, path, message }))).toEqual([
      {
        rule: "landofile.tooling",
        path: ["tooling", "pull"],
        message:
          "Tooling task pull would bind post-pull, which Lando reserves for its own app and remote sync events.",
      },
      {
        rule: "landofile.tooling",
        path: ["tooling", "start"],
        message:
          "Tooling task start would bind pre-start and post-start, which Lando reserves for its own app and remote sync events.",
      },
    ]);
    expect(toolingFindings[0]?.suggestion).toBe("Rename tooling task pull.");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("flags host event cmd dialect and ignores container steps", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-host-shell-events-"));
  try {
    await writeFile(
      join(root, ".lando.yml"),
      'name: hostshell\nevents:\n  post-start:\n    - service: ":host"\n      cmd: "echo $${TOKEN}"\n    - service: web\n      cmd: "echo $${TOKEN}"\n    - echo plain\n    - service: ":host"\n      defer: "echo done >&2"\n  pre-greet:\n    - service: ":host"\n      cmd: "echo $${TOKEN}"\ntooling:\n  greet:\n    service: ":host"\n    cmd: echo hi\n',
    );
    const result = await Effect.runPromise(
      appConfigLint({ cwd: root }).pipe(Effect.provide(PluginRegistryLayer.layer)),
    );
    const hostShell = result.violations.filter((v) => v.rule === "landofile.host-shell");
    expect(hostShell.map((v) => v.path)).toEqual([
      ["events", "post-start", 0, "cmd"],
      ["events", "post-start", 3, "defer"],
      ["events", "pre-greet", 0, "cmd"],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("warns about container steps in events that run while their service is down", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-lint-event-down-"));
  try {
    await writeFile(
      join(root, ".lando.yml"),
      [
        "name: events",
        "primary: web",
        "services:",
        "  web:",
        "    type: nginx",
        "events:",
        "  pre-start:",
        "    - composer install",
        "    - cmd: echo host",
        "      service: ':host'",
        "  post-start: [echo ready]",
        "  post-stop:",
        "    - cmd: cleanup",
        "      service: web",
        "  post-destroy:",
        "    - lando: app:info",
        "",
      ].join("\n"),
    );
    // When
    const result = await Effect.runPromise(
      appConfigLint({ cwd: root }).pipe(Effect.provide(PluginRegistryLayer.layer)),
    );
    // Then
    const findings = result.violations.filter(({ rule }) => rule === "landofile.event");
    expect(findings.map(({ path, severity, reason }) => ({ path, severity, reason }))).toEqual([
      { path: ["events", "pre-start", 0], severity: "warning", reason: "container-step-unavailable" },
      { path: ["events", "post-stop", 0], severity: "warning", reason: "container-step-unavailable" },
    ]);
    expect(findings[0]?.message).toBe(
      "events.pre-start[0] runs in service web before Lando starts it, so the service may not be running.",
    );
    expect(findings[0]?.suggestion).toContain("services.web.build.app");
    expect(findings[1]?.suggestion).toBe(
      'Set ephemeral: true to run it in a one-off container of web, move it to pre-stop, or set service: ":host" to run it on the host.',
    );
    expect(findings[0]?.source).toMatchObject({
      file: join(root, ".lando.yml"),
      path: ["events", "pre-start", 0],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ephemeral steps need no running service, but cannot target the host or run after destroy", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-lint-event-ephemeral-"));
  try {
    await writeFile(
      join(root, ".lando.yml"),
      [
        "name: events",
        "primary: web",
        "services:",
        "  web:",
        "    type: nginx",
        "events:",
        "  pre-start:",
        "    - cmd: composer install",
        "      ephemeral: true",
        "  post-stop:",
        "    - cmd: cleanup",
        "      service: ':host'",
        "      ephemeral: true",
        "  post-destroy:",
        "    - cmd: archive",
        "      service: web",
        "      ephemeral: true",
        "",
      ].join("\n"),
    );
    // When
    const result = await Effect.runPromise(
      appConfigLint({ cwd: root }).pipe(Effect.provide(PluginRegistryLayer.layer)),
    );
    // Then
    const findings = result.violations.filter(({ rule }) => rule === "landofile.event");
    expect(findings.map(({ path, severity }) => ({ path, severity }))).toEqual([
      { path: ["events", "post-stop", 0, "service"], severity: "error" },
      { path: ["events", "post-destroy", 0, "ephemeral"], severity: "error" },
    ]);
    expect(findings[1]?.suggestion).toContain("pre-destroy");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
