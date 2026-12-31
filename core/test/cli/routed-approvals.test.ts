import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pinProjectApprovalRoot } from "@lando/engine/project-approval/authorize";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { saveRoutedProjectApprovals } from "../../src/cli/project-typescript-approval.ts";
import { processInvocationContext } from "../../src/runtime/invocation-context.ts";

const cli = resolve(import.meta.dirname, "../../bin/lando.ts");
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: readonly string[]) => {
  const done = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Lando",
      "-c",
      "user.email=lando@example.test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd },
  );
  if (!done.success) throw new Error(done.stderr.toString());
};

/** A project whose include comes from a repository only an SSH key opens, on a host without a runtime. */
const makeProject = async (files: Readonly<Record<string, string>>) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-routed-approvals-")));
  roots.push(root);
  const at = (...path: readonly string[]) => join(root, ...path);
  await Bun.write(
    at("shared", "part.yml"),
    "commandAliases:\n  custom:\n    up: app:start\ntooling:\n  sync:\n    service: ':host'\n    cmd: echo synced\n",
  );
  git(at("shared"), "init", "-q", "-b", "main");
  git(at("shared"), "add", ".");
  git(at("shared"), "commit", "-qm", "part");
  // Stands in for the SSH client: it runs the requested command here. `swap` is what another process
  // writes to the project while Lando waits for the server.
  await Bun.write(
    at("bin", "ssh"),
    `#!/bin/sh\n[ -d '${at("swap")}' ] && cp -R '${at("swap")}/.' '${at("app")}/'\nfor last; do :; done\nexec sh -c "$last"\n`,
  );
  await chmod(at("bin", "ssh"), 0o755);
  const source = `ssh://git@example.test${at("shared")}`;
  for (const [name, content] of Object.entries(files))
    await Bun.write(at("app", name), content.replaceAll("$SOURCE", source));
  return {
    at,
    approvals: async (): Promise<readonly string[]> => {
      const file = Bun.file(at("conf", "host-approvals.json"));
      if (!(await file.exists())) return [];
      return [...(await file.text()).matchAll(/"scope": ?"([^":]+)/gu)].map(([, kind]) => kind ?? "");
    },
    run: async (...argv: readonly string[]) => {
      const child = Bun.spawn([process.execPath, cli, ...argv], {
        cwd: at("app"),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          PATH: `${at("bin")}:${process.env.PATH}`,
          LANDO_USER_CACHE_ROOT: at("cache"),
          LANDO_USER_DATA_ROOT: at("data"),
          LANDO_USER_CONF_ROOT: at("conf"),
          LANDO_SYSTEM_PLUGIN_ROOT: at("plugins"),
          LANDO_PROVIDER: "podman",
          LANDO_TEST_PODMAN_SOCKET: at("no-engine.sock"),
        },
      });
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { status, output: stdout + stderr };
    },
  };
};

const script = (says: string) => `# ---\n# desc: Probe\n# ---\necho ${says}\n`;
const include = "includes:\n  - source: $SOURCE\n    path: part.yml\n";

// The include defines `up`, so routing waits for the server for both.
test.each(["probe", "up"])(
  "--trust-project %s does not approve a script that changed after the review",
  async (command) => {
    const project = await makeProject({
      ".lando.yml": `name: swapped\n${include}`,
      ".lando/scripts/probe.bun.sh": script("reviewed"),
    });
    await Bun.write(project.at("swap", ".lando/scripts/probe.bun.sh"), script("swapped"));
    const trusted = await project.run("--trust-project", command);
    expect(trusted.status, trusted.output).toBe(1);
    const later = await project.run("probe");
    expect(later.output).toContain("HostApprovalRequiredError");
    expect(trusted.output + later.output).not.toContain("swapped\n");
  },
  60_000,
);

test.each([
  ["the task that runs it", "", ["probe", "--trust-project"]],
  ["an event step that runs it", "events:\n  pre-sync:\n    - task: probe\n", ["--trust-project", "sync"]],
])(
  "--trust-project does not approve a script that changed after the review, for %s",
  async (_name, events, argv) => {
    const project = await makeProject({
      ".lando.yml": `name: swapped\n${include}${events}`,
      ".lando/scripts/probe.bun.sh": script("reviewed"),
    });
    expect((await project.run("--trust-project", "sync")).status).toBe(0);
    // Fetch the previously approved include again so the SSH fixture can swap the script during routing.
    await rm(project.at("cache"), { recursive: true, force: true });
    await Bun.write(project.at("swap", ".lando/scripts/probe.bun.sh"), script("swapped"));
    const trusted = await project.run(...argv);
    expect(trusted.output).toContain("HostApprovalRequiredError");
    expect(trusted.output).not.toContain("swapped\n");
  },
  60_000,
);

test("--trust-project does not approve a script that appeared after the review", async () => {
  const project = await makeProject({ ".lando.yml": `name: added\n${include}` });
  await Bun.write(project.at("swap", ".lando/scripts/probe.bun.sh"), script("added"));
  const trusted = await project.run("--trust-project", "probe");
  expect(trusted.output).toContain("HostApprovalRequiredError");
  expect(trusted.output).not.toContain("added\n");
}, 60_000);

test("trailing --trust-project keeps the approval for the Git credentials an include needs", async () => {
  const project = await makeProject({ ".lando.yml": `name: private\n${include}` });
  const trusted = await project.run("sync", "--trust-project");
  expect(trusted.status, trusted.output).toBe(0);
  expect(await project.approvals()).toContain("git");
  await rm(project.at("cache"), { recursive: true, force: true });
  const later = await project.run("sync");
  expect(later.status, later.output).toBe(0);
}, 60_000);

test("--trust-project keeps the Git approval when a routed task answers help", async () => {
  const project = await makeProject({ ".lando.yml": `name: private\n${include}` });

  const help = await project.run("--trust-project", "sync", "--help", "--format=json");

  expect(help.status, help.output).toBe(0);
  expect(JSON.parse(help.output)).toMatchObject({
    result: { target: { typeable: "sync", source: "tooling" } },
  });
  expect(await project.approvals()).toContain("git");
}, 60_000);

test("trailing --trust-project runs a TypeScript task and saves its approval", async () => {
  const project = await makeProject({
    ".lando.ts":
      'export default { name: "typed", tooling: { probe: { service: ":host", cmd: "echo probed" } } };',
  });
  const trusted = await project.run("probe", "--trust-project");
  expect(trusted.status, trusted.output).toBe(0);
  expect(trusted.output).toContain("probed\n");
  const later = await project.run("probe");
  expect(later.status, later.output).toBe(0);
}, 60_000);

test("a wrapper task's --trust-project neither approves its execution nor saves an approval", async () => {
  const project = await makeProject({
    ".lando.ts":
      'export default { name: "typed", tooling: { probe: { service: ":host", cmd: "echo probed", wrapper: true } } };',
  });
  const refused = await project.run("probe", "--trust-project");
  expect(refused.output).toContain("HostApprovalRequiredError");
  expect(refused.output).not.toContain("probed\n");
  expect(await project.approvals()).toEqual([]);
}, 60_000);

test("an aliased scratch fork does not approve the source app", async () => {
  const project = await makeProject({
    ".lando.ts":
      'export default { name: "typed", commandAliases: { custom: { sf: "apps:scratch:start" } } };',
  });
  const fork = await project.run("--trust-project", "sf", "--fork", "--detach");
  expect(fork.output).toContain("ContainerTransportError");
  expect(fork.output).not.toContain("HostApprovalRequiredError");
  expect(await project.approvals()).toEqual([]);
}, 60_000);

test("an aliased scratch run does not approve the project where it was invoked", async () => {
  const project = await makeProject({
    ".lando.ts": 'export default { name: "typed", commandAliases: { custom: { sr: "apps:scratch:run" } } };',
  });
  const run = await project.run("--trust-project", "sr", "--", "true");
  expect(run.output).toContain("ContainerTransportError");
  expect(run.output).not.toContain("HostApprovalRequiredError");
  expect(await project.approvals()).toEqual([]);
}, 60_000);

test("an alias of a command for the global app does not approve the project where it was invoked", async () => {
  const project = await makeProject({
    ".lando.ts":
      'export default { name: "typed", commandAliases: { custom: { gc: "meta:global:config" } } };',
  });
  for (const argv of [
    ["gc", "--trust-project"],
    ["--trust-project", "gc"],
  ]) {
    const config = await project.run(...argv, "--format=json");
    expect(config.status, config.output).toBe(0);
    expect(config.output).toContain('"command":"meta:global:config"');
    expect(await project.approvals()).toEqual([]);
  }
}, 60_000);

test("--trust-project works for a TypeScript project with a Git include", async () => {
  const project = await makeProject({
    ".lando.ts": 'export default { name: "typed", includes: [{ source: "$SOURCE", path: "part.yml" }] };',
  });
  const trusted = await project.run("--trust-project", "sync");
  expect(trusted.status, trusted.output).toBe(0);
  const later = await project.run("sync");
  expect(later.status, later.output).toBe(0);
}, 60_000);

test("--trust-project saves nothing for a command routing could not find", async () => {
  const project = await makeProject({
    ".lando.ts":
      'export default { name: "broken", includes: ["./missing.yml"], commandAliases: { custom: { up: "app:start" } } };',
  });
  const refused = await project.run("--trust-project", "up", "--dry-run");
  expect(refused.status, refused.output).not.toBe(0);
  expect(await project.approvals()).toEqual([]);
}, 60_000);

test("saving a routed approval uses the invocation's file permissions helper", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-approval-access-")));
  roots.push(root);
  const conf = join(root, "conf");
  const projectApprovalRootPin = await pinProjectApprovalRoot(root);
  const enforced: string[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const access = yield* PrivateFileAccessService;
      yield* saveRoutedProjectApprovals(
        { entries: [{ canonicalRoot: root, scope: "typescript", digest: "a".repeat(64) }], checks: [] },
        {
          ...processInvocationContext(),
          cwd: root,
          env: { LANDO_USER_CONF_ROOT: conf },
          projectApprovalRootPin,
          privateFileAccess: {
            verify: access.verify,
            enforce: (path, kind) => {
              enforced.push(path);
              return access.enforce(path, kind);
            },
          },
        },
      );
    }).pipe(Effect.provide(PrivateFileAccessService.layer)),
  );
  expect(enforced.some((path) => path.startsWith(join(conf, "host-approvals.json.tmp-")))).toBe(true);
}, 60_000);
