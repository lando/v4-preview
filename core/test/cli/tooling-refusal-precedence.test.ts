import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import type { LandoEvent } from "@lando/sdk/services";
import { runCli } from "../../src/cli/index.ts";

const cli = resolve(import.meta.dirname, "../../bin/lando.ts");
const canary = "private-gate-token-927";
const cases = [
  [],
  ["--renderer"],
  [`--renderer=${canary}`, "--format=json"],
  [`--renderer=${canary}`, "--json"],
  ["--format"],
  ["--format=csv"],
  ["--format=table"],
  ["--renderer=plain", `--format=${canary}`],
  ["--json"],
  ["--help"],
  ["--version"],
] as const;

test.each(
  ["bad", "retired"]
    .flatMap((name) =>
      cases.flatMap((tail) => [
        {
          name,
          argv: [name, ...tail],
          machine: tail.some((token) => token === "--json" || token === "--format=json"),
        },
        {
          name,
          argv: ["--format=json", name, ...tail],
          machine: !tail.some((token) => token === "--format=table"),
        },
      ]),
    )
    .concat(
      ["bad", "retired"].map((name) => ({ name, argv: ["help", name, "--format=json"], machine: true })),
    ),
)(
  "refuses $argv before command selections or result-key listing without effects",
  async ({ name, argv, machine }) => {
    const root = await mkdtemp(join(tmpdir(), "lando-tooling-refusal-"));
    try {
      await writeFile(
        join(root, ".lando.yml"),
        `name: refusal
tooling:
  bad:
    service: :host
    cmd: touch body-effect
    flags:
      renderer:
        sensitive: true
        alias: q
      other:
        alias: q
    vars:
      value:
        sh: touch var-effect
  retired:
    disabled: true
    service: :host
    cmd: touch body-effect
events:
  pre-bad:
    - cmd: touch hook-effect
      service: :host
  pre-retired:
    - cmd: touch hook-effect
      service: :host
`,
      );
      const child = Bun.spawn([process.execPath, cli, ...argv], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          LANDO_USER_CONF_ROOT: join(root, "conf"),
          LANDO_USER_DATA_ROOT: join(root, "data"),
          LANDO_USER_CACHE_ROOT: join(root, "cache"),
          LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system"),
        },
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      const tag = name === "bad" ? "ToolingCompileError" : "ToolingDisabledError";
      expect(code, stdout + stderr).toBe(1);
      expect(stdout + stderr).not.toContain(canary);
      if (machine)
        expect(JSON.parse(stdout)).toMatchObject({
          ok: false,
          error: { _tag: tag, source: { path: join(root, ".lando.yml"), task: name } },
        });
      else expect(stderr).toContain(tag);
      for (const path of ["body-effect", "var-effect", "hook-effect"])
        expect(await Bun.file(join(root, path)).exists(), path).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.each([
  { argv: ["retired", "--format=json", "--format=text"], stdout: "human" },
  { argv: ["retired", "--format=text", "-j"], stdout: "human" },
  { argv: ["--format=json", "retired", "--format=text"], stdout: "human" },
  { argv: ["--renderer=json", "retired", "--format=text"], stdout: "human" },
  { argv: ["--jq=.error._tag", "retired", "--jq=.ok"], stdout: "ToolingDisabledError\n" },
  { argv: ["retired", "--jq=false"], stdout: "envelope" },
  { argv: ["retired", "--json=missing"], stdout: "envelope" },
])("refuses without executing after-name output controls: $argv", async ({ argv, stdout }) => {
  const root = await mkdtemp(join(tmpdir(), "lando-refusal-output-"));
  try {
    await writeFile(join(root, ".lando.yml"), "name: refusal-output\ntooling:\n  retired: false\n");
    const io = createBufferedRendererIO();
    const statuses: number[] = [];
    await runCli({
      rootUrl: "",
      argv,
      context: {
        cwd: root,
        env: {
          LANDO_USER_CONF_ROOT: join(root, "conf"),
          LANDO_USER_DATA_ROOT: join(root, "data"),
          LANDO_USER_CACHE_ROOT: join(root, "cache"),
          LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system"),
        },
        io,
        setExitCode: (code) => {
          statuses.push(code);
        },
      },
    });
    expect(statuses).toEqual([1]);
    if (stdout === "human") {
      expect(io.stdout()).toBe("");
      expect(io.stderr()).toContain("code: ToolingDisabledError");
    } else if (stdout === "envelope") {
      expect(JSON.parse(io.stdout())).toMatchObject({ ok: false, error: { _tag: "ToolingDisabledError" } });
    } else {
      expect(io.stdout()).toBe(stdout);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([false, true])(
  "protects supplied strings in refusal diagnostics and observed events (disabled=$disabled)",
  async (disabled) => {
    const root = await mkdtemp(join(tmpdir(), `lando-refusal-observer ${canary} `));
    try {
      await writeFile(
        join(root, ".lando.yml"),
        `name: refusal-observer
tooling:
  bad:
    disabled: ${disabled}
    service: :host
    cmd: touch body-effect
    flags:
      renderer:
        sensitive: true
        alias: q
      other:
        alias: q
`,
      );
      const io = createBufferedRendererIO();
      const events: LandoEvent[] = [];
      const statuses: number[] = [];
      await runCli({
        rootUrl: "",
        argv: ["bad", `--renderer=${canary}`, "--json"],
        context: {
          cwd: root,
          env: {
            ...process.env,
            LANDO_USER_CONF_ROOT: join(root, "conf"),
            LANDO_USER_DATA_ROOT: join(root, "data"),
            LANDO_USER_CACHE_ROOT: join(root, "cache"),
            LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system"),
          },
          io,
          setExitCode: (code) => {
            statuses.push(code);
          },
          observeEvent: (event) => {
            events.push(event);
          },
        },
      });
      expect(statuses).toEqual([1]);
      expect(JSON.parse(io.stdout())).toMatchObject({
        ok: false,
        error: {
          _tag: disabled ? "ToolingDisabledError" : "ToolingCompileError",
          source: { path: join(root.replace(` ${canary} `, " [redacted] "), ".lando.yml") },
        },
      });
      expect(io.stdout() + io.stderr() + JSON.stringify(events)).not.toContain(canary);
      expect(events.filter((event) => event._tag.startsWith("cli-app:bad-"))).toEqual([]);
      expect(await Bun.file(join(root, "body-effect")).exists()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.each([
  { argv: ["--format=json", "retired", "-"], code: 1, expected: "stderr-envelope" },
  { argv: ["retired", "-", "--format=json"], code: 1, expected: "stderr-envelope" },
  { argv: ["live", "-", "--log-level=bogus", "--format=json"], code: 2, expected: "stderr-envelope" },
  { argv: ["--jq=.ok", "retired", "--format=text"], code: 1, expected: "human" },
  { argv: ["--json=ok", "retired", "--format=text"], code: 1, expected: "human" },
  { argv: ["--jq=.ok", "retired", "--format=ndjson"], code: 1, expected: "ndjson-frame" },
  { argv: ["--jq=.ok", "retired"], code: 1, expected: "false\n" },
  { argv: ["--json=ok", "retired", "--format=yaml"], code: 1, expected: "yaml" },
])(
  "routes tooling failure output by its last request and a possible payload: $argv",
  async ({ argv, code, expected }) => {
    const root = await mkdtemp(join(tmpdir(), "lando-refusal-routing-"));
    try {
      await writeFile(
        join(root, ".lando.yml"),
        "name: refusal-routing\ntooling:\n  retired: false\n  live:\n    service: :host\n    cmd: touch body-effect\n",
      );
      const io = createBufferedRendererIO();
      const statuses: number[] = [];
      await runCli({
        rootUrl: "",
        argv,
        context: {
          cwd: root,
          env: {
            LANDO_USER_CONF_ROOT: join(root, "conf"),
            LANDO_USER_DATA_ROOT: join(root, "data"),
            LANDO_USER_CACHE_ROOT: join(root, "cache"),
            LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system"),
          },
          io,
          setExitCode: (status) => {
            statuses.push(status);
          },
        },
      });
      expect(statuses).toEqual([code]);
      switch (expected) {
        case "stderr-envelope":
          expect(io.stdout()).toBe("");
          expect(JSON.parse(io.stderr())).toMatchObject({ ok: false });
          break;
        case "human":
          expect(io.stdout()).toBe("");
          expect(io.stderr()).toContain("code: ToolingDisabledError");
          break;
        case "yaml":
          expect(io.stdout()).toContain("_tag: ToolingDisabledError");
          break;
        case "ndjson-frame":
          expect(JSON.parse(io.stdout())).toMatchObject({
            _tag: "result",
            envelope: { ok: false, error: { _tag: "ToolingDisabledError" } },
          });
          break;
        default:
          expect(io.stdout()).toBe(expected);
      }
      expect(await Bun.file(join(root, "body-effect")).exists()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("a task remapped onto a built-in alias routes failure output by its own argv, not the built-in's", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-remapped-routing-"));
  try {
    await writeFile(
      join(root, ".lando.yml"),
      "name: remapped-routing\ntooling:\n  version:\n    service: :host\n    cmd: touch body-effect\ncommandAliases:\n  custom:\n    version: app:version\n",
    );
    const run = async (argv: string[]) => {
      const io = createBufferedRendererIO();
      const statuses: number[] = [];
      await runCli({
        rootUrl: "",
        argv,
        context: {
          cwd: root,
          env: {
            LANDO_USER_CONF_ROOT: join(root, "conf"),
            LANDO_USER_DATA_ROOT: join(root, "data"),
            LANDO_USER_CACHE_ROOT: join(root, "cache"),
            LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system"),
          },
          io,
          setExitCode: (status) => {
            statuses.push(status);
          },
        },
      });
      return { io, statuses };
    };
    expect((await run(["app:cache:refresh"])).statuses.filter((status) => status !== 0)).toEqual([]);
    const { io, statuses } = await run(["version", "-", "--log-level=bogus", "--format=json"]);
    expect(statuses).toEqual([2]);
    expect(io.stdout()).toBe("");
    expect(JSON.parse(io.stderr())).toMatchObject({ ok: false, error: { _tag: "LogLevelSelectionError" } });
    expect(await Bun.file(join(root, "body-effect")).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
