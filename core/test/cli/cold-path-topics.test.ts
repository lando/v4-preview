import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { allHelpPage, isHelpTopic, rootHelpPage, topicHelpPage } from "../../src/cli/cold-help.ts";
import { COMMAND_TOPICS } from "../../src/cli/command-topics.ts";
import { type HelpPage, renderHelpPage } from "../../src/cli/help-page.ts";

const render = (page: HelpPage, styled = false) => renderHelpPage(page, { styled });
const renderTopic = (topic: string) => {
  if (!isHelpTopic(topic)) throw new Error(`${topic} is not a help topic`);
  return render(topicHelpPage(topic));
};

const coreRoot = resolve(import.meta.dirname, "../..");
const expectedTopics = {
  app: { description: "Operate on the current Lando app." },
  "app:agent": { description: "Project-local agent skill packs for this app." },
  "app:agent:skills": { description: "Install, update, or remove Lando agent skill files." },
  agent: { description: "Project-local agent skill packs for this app." },
  "agent:skills": { description: "Install, update, or remove Lando agent skill files." },
  "app:cache": { description: "App plan, tooling graph, and command index cache." },
  "app:checkpoint": { description: "Capture, inspect, and restore checkpoints of app data." },
  checkpoint: { description: "Capture, inspect, and restore checkpoints of app data." },
  "app:config": { description: "Read/write the current app's Landofile." },
  "app:includes": { description: "Manage the app's includes lockfile." },
  "app:storage": { description: "Inspect, reset, and prune this app's data volumes." },
  storage: { description: "Inspect, reset, and prune this app's data volumes." },
  "app:worktree": { description: "Manage isolated Lando apps in linked Git worktrees." },
  worktree: { description: "Manage isolated Lando apps in linked Git worktrees." },
  apps: { description: "Discover and operate across Lando apps on the host." },
  "apps:scratch": { description: "Short-lived scratch apps." },
  scratch: { description: "Short-lived scratch apps." },
  "apps:workspace": {
    description: "Work on another branch in a separate repository with its own running app.",
  },
  workspace: { description: "Work on another branch in a separate repository with its own running app." },
  meta: { description: "Operate on Lando itself: config, plugins, host setup." },
  "meta:events": { description: "Lifecycle event diagnostics." },
  "meta:snapshots": { description: "Inspect and clean up provider snapshot data." },
  snapshots: { description: "Inspect and clean up provider snapshot data." },
  "meta:sources": { description: "Inspect and clean up the remote source cache." },
  sources: { description: "Inspect and clean up the remote source cache." },
  "meta:global": { description: "Manage the host-level global Lando app." },
  global: { description: "Manage the host-level global Lando app." },
  "meta:plugin": { description: "Plugin install, remove, and authoring commands." },
  plugin: { description: "Plugin install, remove, and authoring commands." },
  "meta:templates": { description: "Inspect project templates." },
  templates: { description: "Inspect project templates." },
  "meta:recipes": { description: "Inspect canonical recipes shipped with Lando." },
  recipes: { description: "Inspect canonical recipes shipped with Lando." },
} as const;

const MORE_POINTERS = [
  "lando help app",
  "lando help apps",
  "lando help meta",
  "lando help plugin",
  "lando help global",
  "lando help recipes",
  "lando help storage",
  "lando help agent",
  "lando help --all",
  "lando <command> --help",
] as const;

describe("cold-path command topics", () => {
  test("native topic table defines all cold-path command topics", () => {
    expect(COMMAND_TOPICS).toEqual(expectedTopics);
  });

  test("root help renders MORE pointers instead of a TOPICS dump", () => {
    // Given / When
    const help = render(rootHelpPage());

    // Then
    expect(help).toContain("MORE");
    expect(help).not.toContain("TOPICS");
    for (const pointer of MORE_POINTERS) {
      expect(help).toContain(pointer);
    }
  });

  test("native topic source exists and legacy ownership is absent", async () => {
    // Given
    const packageJson: unknown = await Bun.file(resolve(coreRoot, "package.json")).json();

    // When
    const nativeExists = await Bun.file(resolve(coreRoot, "src/cli/command-topics.ts")).exists();
    const oclif =
      typeof packageJson === "object" && packageJson !== null && "oclif" in packageJson
        ? packageJson.oclif
        : undefined;

    // Then
    expect(nativeExists).toBe(true);
    expect(typeof oclif === "object" && oclif !== null && "topics" in oclif).toBe(false);
  });
});

describe("cold-path topic and all help", () => {
  test("isHelpTopic accepts locked topics and rejects unknown tokens", () => {
    // Given locked topic names and an unknown token
    // When the guard runs
    // Then only the shipped topics match
    expect(isHelpTopic("app")).toBe(true);
    expect(isHelpTopic("apps")).toBe(true);
    expect(isHelpTopic("plugin")).toBe(true);
    expect(isHelpTopic("global")).toBe(true);
    expect(isHelpTopic("recipes")).toBe(true);
    expect(isHelpTopic("scratch")).toBe(true);
    expect(isHelpTopic("meta")).toBe(true);
    expect(isHelpTopic("nope")).toBe(false);
  });

  test("topic help lists non-common app commands and omits COMMON start", () => {
    // Given / When
    const help = renderTopic("app");

    // Then
    expect(help).toContain("config");
    expect(help).not.toMatch(/^\s+start\s/m);
    expect(help).not.toContain("meta:events:follow");
  });

  test("topic help puts authoring plugin commands under AUTHORING and omits deferred login", () => {
    // Given / When
    const help = renderTopic("plugin");

    // Then
    expect(help).toContain("plugin:add");
    expect(help).toContain("AUTHORING");
    expect(help).not.toContain("plugin:new");
    expect(help).toContain("plugin:build");
    expect(help).not.toContain("meta:events:follow");
  });

  test.each([
    ["storage", ["storage:list", "storage:prune", "storage:reset"]],
    ["agent", ["agent:skills:install", "agent:skills:remove", "agent:skills:update"]],
    [
      "checkpoint",
      ["checkpoint:create", "checkpoint:list", "checkpoint:prune", "checkpoint:remove", "checkpoint:restore"],
    ],
    ["worktree", ["worktree:create", "worktree:destroy", "worktree:list"]],
    [
      "workspace",
      [
        "workspace:budget",
        "workspace:create",
        "workspace:export",
        "workspace:fetch",
        "workspace:list",
        "workspace:remove",
        "workspace:start",
        "workspace:status",
        "workspace:stop",
      ],
    ],
  ] as const)("the top-level alias namespace %s is a topic listing its commands", (topic, commands) => {
    // Given a namespace formed only by top-level aliases of built-in commands
    // When its topic help renders
    const help = renderTopic(topic);

    // Then it is a topic whose rows are exactly those commands
    expect(isHelpTopic(topic)).toBe(true);
    const [, rows = ""] = help.split(`\n${topic.toUpperCase()}\n`);
    expect(rows.split("\n").flatMap((line) => line.match(/^ {2}(\S+)/u)?.[1] ?? [])).toEqual([...commands]);
    // The longest name still leaves two spaces before its summary.
    expect(rows.split("\n").filter((line) => line.startsWith("  "))).toEqual(
      commands.map(() => expect.stringMatching(/^ {2}\S+ {2,}\S/u)),
    );
  });

  test("all help includes deferred built-ins and omits a TOPICS dump", () => {
    // Given / When
    const help = render(allHelpPage());

    // Then
    expect(help).toContain("events:follow");
    expect(help).toContain("meta:events:follow");
    expect(help).not.toContain("TOPICS");
  });

  test("forced style wraps headers in SGR and style false stays plain", () => {
    // Given / When
    const styled = render(rootHelpPage(), true);
    const plain = render(rootHelpPage());

    // Then
    expect(styled).toContain("\x1b[2mCOMMON\x1b[0m");
    expect(styled).toContain("\x1b[36mstart");
    expect(styled).toContain("\x1b[0m    Start the current Lando app. \x1b[2m(app:start)\x1b[0m");
    expect(Bun.stripANSI(styled)).toBe(plain);
    expect(plain).not.toContain("\x1b[");
    expect(plain).toContain("COMMON");
  });
});
