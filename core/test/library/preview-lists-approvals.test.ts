import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openLandoRuntime } from "@lando/core";
import { AbsolutePath } from "@lando/core/schema";
import { Effect } from "effect";
import { openStdioSession } from "../mcp/stdio-session.ts";

const cli = resolve(import.meta.dirname, "../../bin/lando.ts");
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** A project whose start asks about a mount, and about steps and a script that run long after it. */
const makeProject = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-preview-lists-")));
  roots.push(root);
  const at = (...path: readonly string[]) => AbsolutePath.make(join(root, ...path));
  await Bun.write(
    at("app", ".lando.yml"),
    `name: preview-lists
commandAliases:
  custom:
    up: app:start
router:
  enabled: false
events:
  post-start:
    - task: greet
  post-destroy:
    - command: app:probe
tooling:
  greet:
    service: ":host"
    cmd: echo started
services:
  web:
    type: node:22
    command: node server.js
    volumes: ["/etc/hostname:/h:ro"]
`,
  );
  await Bun.write(at("app", ".lando/scripts/probe.bun.sh"), "# ---\n# desc: Probe\n# ---\necho probed\n");
  const env = {
    ...process.env,
    LANDO_USER_DATA_ROOT: at("data"),
    LANDO_USER_CACHE_ROOT: at("cache"),
    LANDO_USER_CONF_ROOT: at("conf"),
    LANDO_SYSTEM_PLUGIN_ROOT: at("plugins"),
    LANDO_PROVIDER: "podman",
    LANDO_TEST_PODMAN_SOCKET: at("no-engine.sock"),
  };
  return {
    at,
    env,
    approvals: () => Bun.file(at("conf", "host-approvals.json")).exists(),
    refused: async (...argv: readonly string[]) => {
      const child = Bun.spawn([process.execPath, cli, ...argv, "--format=json"], {
        cwd: at("app"),
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      const last = JSON.parse(stdout.trimEnd().split("\n").at(-1) ?? "");
      const { error } = last.envelope ?? last;
      expect(error?._tag, stdout + stderr).toBe("HostApprovalRequiredError");
      return error;
    },
  };
};

const EVERYTHING = ["bind-mount", "event-command", "tooling-command", "event-command", "script"];
const kinds = (items: readonly { readonly kind: string }[]) => items.map(({ kind }) => kind);

test("a dry run lists all that the command would ask about, also through an alias", async () => {
  const project = await makeProject();
  for (const command of ["start", "restart", "rebuild", "up"]) {
    const { items, remediation } = await project.refused(command, "--dry-run");
    expect(kinds(items)).toEqual(EVERYTHING);
    expect(remediation).toContain("lando app:trust");
    expect(remediation).not.toContain("--trust-project");
  }
  expect(await project.approvals()).toBe(false);
}, 60_000);

test("a library preview lists all that a start would ask about, and never asks the host", async () => {
  const { at, approvals } = await makeProject();
  let asked = 0;
  const outcome = await Effect.runPromise(
    Effect.scoped(
      openLandoRuntime({
        cwd: at("app"),
        config: {
          userDataRoot: at("data"),
          userConfRoot: at("conf"),
          userCacheRoot: at("cache"),
          systemPluginRoot: at("plugins"),
        },
        plugins: { policy: "bundled-only" },
        projectHostApproval: () => {
          asked++;
          return true;
        },
      }).pipe(
        Effect.flatMap((runtime) => runtime.app()),
        Effect.flatMap((app) => Effect.flip(app.previewChanges({ operation: "start" }))),
      ),
    ),
  );
  if (outcome._tag !== "HostApprovalRequiredError") throw outcome;
  expect(kinds(outcome.items)).toEqual(EVERYTHING);
  expect(outcome.remediation).not.toContain("--trust-project");
  expect(asked).toBe(0);
  expect(await approvals()).toBe(false);
}, 60_000);

test("a dry run in an MCP session started with --trust-project lists it all too", async () => {
  const { at, env, approvals } = await makeProject();
  const session = openStdioSession({
    command: [process.execPath, cli, "--trust-project", "mcp"],
    cwd: at("app"),
    env,
  });
  try {
    await session.initialize();
    const called = JSON.stringify(
      await session.request("tools/call", { name: "app:start", arguments: { flags: { "dry-run": true } } }),
    );
    for (const kind of ["HostApprovalRequiredError", ...EVERYTHING]) expect(called).toContain(kind);
    expect(called).not.toContain("--trust-project");
    expect(await approvals()).toBe(false);
  } finally {
    session.child.kill();
    await session.child.exited;
  }
}, 60_000);
