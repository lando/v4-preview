import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeAppCommandCacheStrict } from "@lando/engine/cache/command-index-writer";
import { installEngineComposition } from "@lando/engine/composition";
import { renderGlobalDist } from "@lando/engine/global-app/service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { Effect } from "effect";
import { runCli } from "../../src/cli/run.ts";
import { withInteractionServiceOverride } from "../../src/interaction/testing-override.ts";
import { baseEngineCompositionInputs } from "../../src/runtime/engine-composition.ts";
import { makeTestInteractionService } from "../../src/testing/interaction.ts";

/** A TypeScript Landofile that appends one line to `marker` each time Lando evaluates it. */
const countingLandofile = (marker: string) =>
  [
    `const seen = await Bun.file(${JSON.stringify(marker)}).exists() ? await Bun.file(${JSON.stringify(marker)}).text() : "";`,
    `await Bun.write(${JSON.stringify(marker)}, seen + "read\\n");`,
    'export default { name: "help-read", commandAliases: { custom: { ver: "meta:version" } } };',
    "",
  ].join("\n");

test.each(["explicit", "interactive"])(
  "%s invocation reports only scopes saved before a later failure",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "lando-progressive-host-approval-"));
    try {
      const app = join(root, "app");
      const earlier = join(app, ".lando.ts");
      const later = join(app, ".lando.local.yml");
      await Bun.write(earlier, 'export default { name: "progressive-approval" };');
      await Bun.write(later, "name: [\n");
      await Bun.write(
        join(app, ".lando/scripts/probe.bun.sh"),
        "# ---\n# desc: Inert scope\n# ---\necho inert\n",
      );
      const env = {
        ...process.env,
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_USER_DATA_ROOT: join(root, "data"),
        LANDO_USER_CONF_ROOT: join(root, "conf"),
        LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
      };
      const invoke = async (argv: readonly string[]) => {
        const io = createBufferedRendererIO();
        const statuses: number[] = [];
        await runCli({
          argv,
          rootUrl: "",
          context: { cwd: app, env, io, setExitCode: (code) => statuses.push(code) },
        });
        return { io, status: statuses.at(-1) ?? 0 };
      };
      const args = mode === "explicit" ? ["--trust-project", "app:config", "--format=json"] : ["app:config"];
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
      const failed = await withInteractionServiceOverride(interaction, () => invoke(args));
      expect(prompts).toBe(mode === "interactive" ? 1 : 0);
      expect(failed.status).toBe(1);
      if (mode === "explicit") expect(JSON.parse(failed.io.stdout())).toMatchObject({ ok: false });
      const grants = JSON.parse(await Bun.file(join(env.LANDO_USER_CONF_ROOT, "host-approvals.json")).text());
      expect(JSON.stringify(grants)).toContain("typescript:.lando.ts");
      // Nothing ran the script, so nobody approved it.
      expect(JSON.stringify(grants)).not.toContain("script:probe.bun.sh");

      const alreadySaved = await withInteractionServiceOverride(interaction, () => invoke(args));
      expect(alreadySaved.status).toBe(1);
      expect(prompts).toBe(mode === "interactive" ? 1 : 0);
      await rm(later);
      const reused = await invoke(["app:config", "--format=json"]);
      expect(reused.status).toBe(0);
      expect(reused.io.stdout()).toContain("progressive-approval");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.each([
  ["--format=json", 0],
  ["--no-interactive", 0],
  ["--format=text", 1],
] as const)(
  "native dispatch suppresses authored tooling approval prompts for %s",
  async (flag, expectedPrompts) => {
    const root = await mkdtemp(join(tmpdir(), "lando-unattended-host-approval-"));
    try {
      const app = join(root, "app");
      await Bun.write(
        join(app, ".lando.yml"),
        [
          "name: unattended-approval",
          "tooling:",
          "  probe:",
          "    service: ':host'",
          "    cmd: ':'",
          "    vars:",
          "      INERT:",
          "        sh: ':'",
          "",
        ].join("\n"),
      );
      const env = {
        ...process.env,
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_USER_DATA_ROOT: join(root, "data"),
        LANDO_USER_CONF_ROOT: join(root, "conf"),
        LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
      };
      const io = createBufferedRendererIO();
      const statuses: number[] = [];
      let prompts = 0;
      const interaction = {
        ...makeTestInteractionService().service,
        isInteractive: Effect.succeed(true),
        confirm: () =>
          Effect.sync(() => {
            prompts++;
            return false;
          }),
      };
      await withInteractionServiceOverride(interaction, () =>
        runCli({
          argv: ["probe", "--renderer=plain", flag],
          rootUrl: "",
          context: { cwd: app, env, io, setExitCode: (code) => statuses.push(code) },
        }),
      );
      expect(statuses.at(-1)).toBe(1);
      expect(io.stdout() + io.stderr()).toContain("HostApprovalRequiredError");
      expect(prompts).toBe(expectedPrompts);
      expect(await Bun.file(join(env.LANDO_USER_CONF_ROOT, "host-approvals.json")).exists()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test("inert native commands and leading flag failures never evaluate project TypeScript", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-inert-project-help-"));
  try {
    const app = join(root, "app");
    const marker = join(root, "evaluations");
    await Bun.write(join(app, ".lando.ts"), countingLandofile(marker));
    const env = {
      ...process.env,
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_USER_DATA_ROOT: join(root, "data"),
      LANDO_USER_CONF_ROOT: join(root, "conf"),
      LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
    };
    for (const [argv, expected] of [
      [["meta:version"], 0],
      [["--version"], 0],
      [["meta:config", "--help"], 0],
      [["create", "--help", "--format=json"], 0],
      [["help", "create", "--format=json"], 0],
      [["help", "scratch:nope", "--format=json"], 2],
      [["help", "workspace:nope", "--format=json"], 2],
      [["help", "workspace", "--format=json"], 0],
      [["start", "--format=json"], 1],
      [["help", "meta:version"], 0],
      [["--format=invalid", "ver"], 2],
      [["help", "ver", "--format=json"], 1],
    ] as const) {
      const io = createBufferedRendererIO();
      const statuses: number[] = [];
      await runCli({
        argv,
        rootUrl: "",
        context: { cwd: app, env, io, setExitCode: (code) => statuses.push(code) },
      });
      expect({ argv, status: statuses.at(-1) ?? 0 }).toEqual({ argv, status: expected });
      expect(await Bun.file(marker).exists()).toBe(false);
      if (expected === 1) expect(io.stdout() + io.stderr()).toContain("HostApprovalRequiredError");
      if (expected === 2 && argv[0] === "help")
        expect(JSON.parse(io.stdout())).toMatchObject({
          ok: false,
          error: { _tag: "UnknownCommandError", commandToken: argv[1] },
        });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test.each([
  { index: "stale", argv: ["version", "--help"] },
  { index: "stale", argv: ["help", "version"] },
  { index: "missing", argv: ["version", "--help"] },
  { index: "missing", argv: ["help", "version"] },
] as const)(
  "Given a $index index, when `lando $argv` asks for a remappable alias's help, then the app's alias policy is read once",
  async ({ index, argv }) => {
    const root = await mkdtemp(join(tmpdir(), "lando-help-policy-read-"));
    try {
      // Given an app whose Landofile binds `ver` to meta:version, with no index or one built before that
      const app = join(root, "app");
      const marker = join(root, "evaluations");
      const env = {
        ...process.env,
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_USER_DATA_ROOT: join(root, "data"),
        LANDO_USER_CONF_ROOT: join(root, "conf"),
      };
      await Bun.write(join(app, ".lando.yml"), "name: help-read\n");
      if (index === "stale")
        await Effect.runPromise(
          writeAppCommandCacheStrict({
            env,
            landofile: { name: "help-read" },
            entries: [],
            cwd: app,
            cacheRoot: env.LANDO_USER_CACHE_ROOT,
          }),
        );
      await rm(join(app, ".lando.yml"));
      await writeFile(join(app, ".lando.ts"), countingLandofile(marker));
      const io = createBufferedRendererIO();
      const statuses: number[] = [];

      // When
      await runCli({
        argv: ["--trust-project", ...argv, "--format=json"],
        rootUrl: "",
        context: { cwd: app, env, io, setExitCode: (code) => statuses.push(code) },
      });

      // Then help names the binding the one read found, and the Landofile was evaluated once
      expect({ failures: statuses.filter((code) => code !== 0), stderr: io.stderr() }).toEqual({
        failures: [],
        stderr: "",
      });
      const target = JSON.parse(io.stdout()).result.target;
      expect(target).toMatchObject({
        canonicalId: "meta:version",
        typeable: "ver",
        resolution: { typed: "version", kind: "alias", fixed: false },
      });
      expect(await Bun.file(marker).text()).toBe("read\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test.each([
  ["egress: none", ["egress"]],
  ["services:\n  web:\n    type: lando\n    egress: none", ["services", "web", "egress"]],
  ["agent:\n  sandboxes:\n    trial:\n      provider: synthetic", ["agent"]],
] as const)("unsupported networking configuration fails closed: %s", async (input, path) => {
  const root = await mkdtemp(join(tmpdir(), "lando-unsupported-project-posture-"));
  try {
    const app = join(root, "app");
    await Bun.write(join(app, ".lando.yml"), `name: inert-posture\n${input}\n`);
    const io = createBufferedRendererIO();
    const statuses: number[] = [];
    await runCli({
      argv: ["app:config", "--format=json"],
      rootUrl: "",
      context: {
        cwd: app,
        env: {
          ...process.env,
          LANDO_PROVIDER: "no-such-provider",
          LANDO_USER_CACHE_ROOT: join(root, "cache"),
          LANDO_USER_DATA_ROOT: join(root, "data"),
          LANDO_USER_CONF_ROOT: join(root, "conf"),
          LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
        },
        io,
        setExitCode: (code) => statuses.push(code),
      },
    });
    expect(statuses.at(-1)).toBe(1);
    expect(JSON.parse(io.stdout()).error).toMatchObject({
      _tag: "LandofileValidationError",
      issues: expect.arrayContaining([expect.objectContaining({ path })]),
    });
    expect(await Bun.file(join(root, "conf", "host-approvals.json")).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([["--format=json"], ["--no-interactive"]])(
  "unresolved tooling with trailing %s refuses TypeScript without a prompt",
  async (flag) => {
    const root = await mkdtemp(join(tmpdir(), "lando-unresolved-approval-"));
    try {
      const app = join(root, "app");
      const marker = join(root, "evaluation");
      await Bun.write(join(app, ".lando.yml"), "name: routing-approval\n");
      await Bun.write(join(app, ".lando.local.ts"), countingLandofile(marker));
      const env = {
        ...process.env,
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_USER_DATA_ROOT: join(root, "data"),
        LANDO_USER_CONF_ROOT: join(root, "conf"),
        LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
      };
      const io = createBufferedRendererIO();
      const statuses: number[] = [];
      let prompts = 0;
      await withInteractionServiceOverride(
        {
          ...makeTestInteractionService().service,
          isInteractive: Effect.succeed(true),
          confirm: () =>
            Effect.sync(() => {
              prompts++;
              return false;
            }),
        },
        () =>
          runCli({
            argv: ["unresolved-probe", "--renderer=plain", flag],
            rootUrl: "",
            context: { cwd: app, env, io, setExitCode: (code) => statuses.push(code) },
          }),
      );
      expect(statuses.at(-1)).toBe(1);
      expect(io.stdout() + io.stderr()).toContain("HostApprovalRequiredError");
      expect(prompts).toBe(0);
      expect(await Bun.file(marker).exists()).toBe(false);
      expect(await Bun.file(join(env.LANDO_USER_CONF_ROOT, "host-approvals.json")).exists()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test("the managed global Landofile needs explicit approval at its own root", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-managed-global-approval-"));
  try {
    const data = join(root, "data");
    const global = join(data, "global");
    const marker = join(root, "global-evaluations");
    await Bun.write(join(global, ".lando.yml"), "name: global\n");
    await Bun.write(join(global, ".lando.local.ts"), countingLandofile(marker));
    const env = {
      ...process.env,
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_USER_DATA_ROOT: data,
      LANDO_USER_CONF_ROOT: join(root, "conf"),
      LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
    };
    const invoke = async (cwd: string, ...argv: string[]) => {
      const io = createBufferedRendererIO();
      const statuses: number[] = [];
      await runCli({
        argv: [...argv, "--format=json"],
        rootUrl: "",
        context: { cwd, env, io, setExitCode: (code) => statuses.push(code) },
      });
      return { output: JSON.parse(io.stdout()), code: statuses.at(-1) ?? 0 };
    };
    const validate = "meta:global:config:validate";
    expect(await invoke(root, validate)).toMatchObject({
      code: 1,
      output: { error: { _tag: "HostApprovalRequiredError", appRoot: global } },
    });
    expect(await Bun.file(marker).exists()).toBe(false);
    expect(await invoke(root, "app:trust")).toMatchObject({
      code: 1,
      output: { error: { _tag: "LandofileNotFoundError" } },
    });
    expect(await Bun.file(marker).exists()).toBe(false);

    const sibling = join(root, "sibling");
    const siblingMarker = join(root, "sibling-evaluations");
    await Bun.write(join(sibling, ".lando.ts"), countingLandofile(siblingMarker));
    await Bun.write(join(global, ".lando/scripts/probe.bun.sh"), "# ---\n# desc: Inert scope\n# ---\ntrue\n");
    expect(await invoke(sibling, validate, "--trust-project")).toMatchObject({
      code: 0,
      output: { result: { valid: true } },
    });
    // A global command neither reads nor approves the project it is run from.
    expect(await invoke(sibling, "global:config", "validate")).toMatchObject({
      code: 0,
      output: { result: { valid: true } },
    });
    const approvals = Bun.file(join(env.LANDO_USER_CONF_ROOT, "host-approvals.json"));
    expect(await approvals.text()).not.toContain("script:probe.bun.sh");
    expect(await invoke(sibling, "app:config")).toMatchObject({
      code: 1,
      output: { error: { _tag: "HostApprovalRequiredError", appRoot: sibling } },
    });
    expect(await Bun.file(siblingMarker).exists()).toBe(false);
    await Bun.write(join(data, ".lando.yml"), "name: neighboring-project\n");
    await Bun.write(join(data, ".lando.local.ts"), 'export default { name: "neighboring-project" };');
    expect(await invoke(data, "app:trust")).toMatchObject({ code: 0 });
    const managedFiles = [join(global, ".lando.yml"), join(global, ".lando.local.ts")];
    const layers = await Promise.all(managedFiles.map((file) => Bun.file(file).text()));
    await Promise.all(managedFiles.map((file) => rm(file)));
    expect(await invoke(global, "app:trust", "--revoke")).toMatchObject({
      code: 0,
      output: { result: { appRoot: global } },
    });
    expect(await invoke(data, "app:config")).toMatchObject({ code: 0 });
    await Promise.all(managedFiles.map((file, index) => Bun.write(file, layers[index] ?? "")));
    await rm(marker);
    expect(await invoke(root, validate)).toMatchObject({
      code: 1,
      output: { error: { _tag: "HostApprovalRequiredError" } },
    });
    expect(await Bun.file(marker).exists()).toBe(false);
    expect(await invoke(global, "app:trust")).toMatchObject({ code: 0 });
    expect(await invoke(root, validate)).toMatchObject({ code: 0, output: { result: { valid: true } } });
    expect(await Bun.file(marker).text()).toBe("read\nread\n");

    // A generated file from before a config key was renamed no longer loads as written.
    const olderDist = renderGlobalDist({
      mailpit: { type: "compose", image: "mailpit", routes: ["mailpit.{{ proxy.defaultDomain }}"] },
    });
    await Bun.write(join(global, ".lando.dist.yml"), olderDist);
    expect(await invoke(global, "app:trust")).toMatchObject({ code: 0 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("app:trust reports the origin file for a Git-only approval", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-git-only-approval-"));
  const composition = globalThis.__landoEngineCompositionInputs ?? baseEngineCompositionInputs;
  try {
    const url = "git@example.test:team/assets.git";
    const file = join(root, ".lando.yml");
    await writeFile(
      file,
      `name: git-only-approval
includes:
  - source: ${url}
    path: fragment.yml
`,
    );
    let admitted = 0;
    installEngineComposition({
      ...composition,
      landofileSourcePorts: () => ({
        sources: {
          git: {
            fetch: async ({ dest, authorizeHostAccess }) => {
              if (authorizeHostAccess === undefined) throw new Error("Missing Git approval");
              await authorizeHostAccess({ url, authentication: "ssh" });
              admitted++;
              await Bun.write(join(dest, "fragment.yml"), "services:\n  web:\n    type: php\n");
              return { commit: "a".repeat(40) };
            },
          },
        },
      }),
    });
    const env = {
      ...process.env,
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_USER_DATA_ROOT: join(root, "data"),
      LANDO_USER_CONF_ROOT: join(root, "conf"),
      LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
    };
    const io = createBufferedRendererIO();
    const statuses: number[] = [];
    await runCli({
      argv: ["app:trust"],
      rootUrl: "",
      context: { cwd: root, env, io, setExitCode: (code) => statuses.push(code) },
    });
    if ((statuses.at(-1) ?? 0) !== 0) throw new Error(io.stderr() + io.stdout());
    expect(admitted).toBe(1);
    expect(io.stdout()).toStartWith("Approved for ");
    expect(io.stdout()).toContain(
      [
        "  Use your SSH keys to download this repository",
        "      git@example.test:team/assets.git",
        "    from .lando.yml, includes[0]",
      ].join("\n"),
    );
    expect(await Bun.file(join(env.LANDO_USER_CONF_ROOT, "host-approvals.json")).text()).toContain('"git:');
  } finally {
    installEngineComposition(composition);
    await rm(root, { recursive: true, force: true });
  }
});
