import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { PreviewAppResult } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { runCli } from "../../src/cli/run.ts";
import { withInteractionServiceOverride } from "../../src/interaction/testing-override.ts";
import { makeTestInteractionService } from "../../src/testing/interaction.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** A project on a host whose container runtime does not answer, with a terminal that approves everything. */
const makeProject = async (files: Readonly<Record<string, string>>, config?: string) => {
  const root = await mkdtemp(join(tmpdir(), "lando-preview-"));
  roots.push(root);
  const app = join(root, "app");
  for (const [name, content] of Object.entries(files)) await Bun.write(join(app, name), content);
  if (config !== undefined) await Bun.write(join(root, "conf", "config.yml"), config);
  const env = {
    ...process.env,
    LANDO_USER_CACHE_ROOT: join(root, "cache"),
    LANDO_USER_DATA_ROOT: join(root, "data"),
    LANDO_USER_CONF_ROOT: join(root, "conf"),
    LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
    LANDO_PROVIDER: "podman",
    LANDO_TEST_PODMAN_SOCKET: join(root, "no-engine.sock"),
    LANDO_SECRET_SET: "hunter2",
  };
  let prompts = 0;
  const interaction = {
    ...makeTestInteractionService().service,
    isInteractive: Effect.succeed(true),
    confirm: () =>
      Effect.sync(() => {
        prompts++;
        return true;
      }),
  };
  return {
    approvals: () => Bun.file(join(env.LANDO_USER_CONF_ROOT, "host-approvals.json")).exists(),
    state: async () => {
      const files = await readdir(root, { recursive: true, withFileTypes: true });
      return Promise.all(
        files
          .map((file) => ({ path: join(file.parentPath, file.name), directory: file.isDirectory() }))
          .sort((a, b) => a.path.localeCompare(b.path))
          .map(async ({ path, directory }) => [path, directory ? "" : await readFile(path, "base64")]),
      );
    },
    run: async (...argv: readonly string[]) => {
      const io = createBufferedRendererIO();
      let status = 0;
      prompts = 0;
      await withInteractionServiceOverride(interaction, () =>
        runCli({
          argv,
          rootUrl: "",
          context: {
            cwd: app,
            env,
            io,
            setExitCode: (code) => {
              status = code;
            },
          },
        }),
      );
      return { status, stdout: io.stdout(), output: io.stdout() + io.stderr(), prompts };
    },
  };
};

/** Start and rebuild write one JSON line per event before the result; restart writes the result alone. */
const resultEnvelope = (stdout: string) => {
  const last = JSON.parse(stdout.trimEnd().split("\n").at(-1) ?? "");
  return last.envelope ?? last;
};

const landofile = `name: preview-cli
events:
  pre-start:
    - touch ran
services:
  web:
    type: node:22
    command: node server.js
    environment:
      A: \${secret:SET}
      B: \${secret:GONE}
`;

test.each(["start", "restart", "rebuild"] as const)(
  "%s --dry-run succeeds with a missing secret and no runtime, and changes nothing",
  async (operation) => {
    const project = await makeProject({ ".lando.yml": landofile });
    const before = await project.state();

    const machine = await project.run(operation, "--dry-run", "--format=json");
    expect(machine.status, machine.output).toBe(0);
    const { result } = resultEnvelope(machine.stdout);
    expect(Schema.decodeUnknownSync(PreviewAppResult)(result)).toEqual(result);
    expect(result).toMatchObject({
      dryRun: true,
      operation,
      runtime: "unavailable",
      services: [{ service: "web", action: "unknown" }],
      secrets: [
        { name: "SET", status: "available", services: ["web"] },
        { name: "GONE", status: "missing", services: ["web"] },
      ],
    });
    expect(result.notes.map(({ code }: { code: string }) => code)).toContain("runtime-not-observed");

    const text = await project.run(operation, "--dry-run", "--renderer=plain");
    expect(text.status, text.output).toBe(0);
    expect(text.stdout).toContain("nothing was changed");
    expect(text.stdout).toMatch(/GONE: missing\n.*web/u);
    expect(machine.output + text.output).not.toContain("hunter2");
    expect([machine.prompts, text.prompts]).toEqual([0, 0]);
    expect(await project.state()).toEqual(before);
  },
  60_000,
);

test.each([
  [
    "a TypeScript Landofile",
    { ".lando.ts": 'export default { name: "preview-ts", services: { web: { type: "node:22" } } };' },
  ],
  [
    "a mount from outside the project",
    {
      ".lando.yml":
        "name: preview-bind\nservices:\n  web:\n    type: node:22\n    volumes: ['/etc/hostname:/h:ro']\n",
    },
  ],
])("an unapproved project with %s is refused without a prompt or any change", async (_label, files) => {
  const project = await makeProject(files);
  const before = await project.state();
  for (const command of ["start", "app:rebuild"]) {
    const refused = await project.run(command, "--dry-run", "--renderer=plain");
    expect(refused.status).toBe(1);
    expect(refused.output).toContain("HostApprovalRequiredError");
    expect(refused.output).toContain("lando app:trust");
    expect(refused.output).not.toContain("--trust-project");
    expect(refused.prompts).toBe(0);
  }
  expect(await project.state()).toEqual(before);
});

test("the command an approval error names lets the next preview through", async () => {
  const project = await makeProject({
    ".lando.yml":
      "name: preview-bind\nservices:\n  web:\n    type: node:22\n    volumes: ['/etc/hostname:/h:ro']\n",
  });
  expect((await project.run("start", "--dry-run")).status).toBe(1);
  expect((await project.run("app:trust")).status).toBe(0);
  const previewed = await project.run("start", "--dry-run", "--renderer=plain");
  expect(previewed.status, previewed.output).toBe(0);
});

test.each([
  "--trust-project start --dry-run",
  "app:restart --dry-run --trust-project",
  "rebuild --dry-run --trust-project",
])("%s is refused and saves no approval", async (argv) => {
  const project = await makeProject({ ".lando.ts": 'export default { name: "preview-ts" };' });
  const refused = await project.run(...argv.split(" "), "--format=json");
  expect(refused.status).toBe(2);
  expect(resultEnvelope(refused.stdout).error).toMatchObject({
    _tag: "CommandInputValidationError",
    field: "trust-project",
  });
  expect(await project.approvals()).toBe(false);
});

/** Host settings that give each previewed command a name of the user's own. */
const CUSTOM_ALIASES =
  "commandAliases:\n  custom:\n    up: app:start\n    again: app:restart\n    fresh: app:rebuild\n";

test.each(["up", "again", "fresh"])(
  "a custom alias %s takes no --trust-project with --dry-run",
  async (alias) => {
    const typed = { ".lando.ts": 'export default { name: "preview-ts" };' };
    const inApp = {
      ".lando.ts": `export default { name: "preview-ts", commandAliases: { custom: { up: "app:start", again: "app:restart", fresh: "app:rebuild" } } };`,
    };
    for (const project of [await makeProject(typed, CUSTOM_ALIASES), await makeProject(inApp)]) {
      const leading = await project.run("--trust-project", alias, "--dry-run", "--format=json");
      expect(leading.status, leading.output).toBe(2);
      expect(resultEnvelope(leading.stdout).error).toMatchObject({
        _tag: "CommandInputValidationError",
        field: "trust-project",
      });
      expect(await project.approvals()).toBe(false);

      // Nothing names the command before the project is approved, so the approval error comes first.
      const trailing = await project.run(alias, "--dry-run", "--trust-project", "--format=json");
      expect(trailing.status, trailing.output).toBe(1);
      const { error } = resultEnvelope(trailing.stdout);
      expect(error._tag).toBe("HostApprovalRequiredError");
      expect(error.remediation).toContain("lando app:trust");
      expect(error.remediation).not.toContain("--trust-project");
      expect(await project.approvals()).toBe(false);
    }
  },
);

test("a custom alias without --dry-run still saves the approval --trust-project gives", async () => {
  const project = await makeProject(
    { ".lando.ts": 'export default { name: "preview-ts" };' },
    CUSTOM_ALIASES,
  );
  await project.run("--trust-project", "up", "--format=json");
  expect(await project.approvals()).toBe(true);
});

test.each([
  { argv: "--dry-run", trustProject: false },
  { argv: "-- --dry-run", trustProject: true },
])("the approval error of a task run with $argv names commands that work", async ({ argv, trustProject }) => {
  const files = {
    ".lando.ts":
      'export default { name: "preview-ts", tooling: { sync: { service: ":host", cmd: "echo synced" } } };',
  };
  const forwarded = argv.split(" ");
  const project = await makeProject(files);
  const refused = await project.run("sync", ...forwarded);
  expect(refused.status).toBe(1);
  expect(refused.output).toContain("lando app:trust");
  expect(refused.output.includes("--trust-project")).toBe(trustProject);
  expect((await project.run("app:trust")).status).toBe(0);
  const approved = await project.run("sync", ...forwarded);
  expect(approved.status, approved.output).toBe(0);

  const trusting = await makeProject(files);
  const trusted = await trusting.run("--trust-project", "sync", ...forwarded);
  expect(trusted.status, trusted.output).toBe(0);
  expect(await trusting.approvals()).toBe(true);
});

test.each(["start", "restart", "rebuild"])(
  "%s --dry-run cannot tell whether --restore-point is needed, so it refuses the pair",
  async (command) => {
    const project = await makeProject({ ".lando.yml": landofile });
    const before = await project.state();
    const refused = await project.run(command, "--dry-run", "--restore-point", "point", "--format=json");
    expect(refused.status).toBe(2);
    expect(resultEnvelope(refused.stdout).error).toMatchObject({
      field: "restore-point",
      reason: "conflict",
    });
    expect(await project.state()).toEqual(before);
  },
);

test("a preview writes no status report, so --web is refused", async () => {
  const project = await makeProject({ ".lando.yml": landofile });
  const refused = await project.run("start", "--dry-run", "--web", "--format=json");
  expect(refused.status).toBe(2);
  expect(resultEnvelope(refused.stdout).error).toMatchObject({ field: "web", reason: "conflict" });
});
