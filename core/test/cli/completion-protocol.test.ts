import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { updateHandoffDir } from "@lando/paths";
import { renderCompletionScript } from "../../src/cli/completion/adapters.ts";
import { encodeCompletionReply, parseCompletionRequest } from "../../src/cli/completion/protocol.ts";

const entry = resolve(import.meta.dirname, "../../bin/lando.ts");

let root: string;
let app: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lando-completion-")));
  app = join(root, "app");
  await mkdir(app);
});
afterEach(() => rm(root, { recursive: true, force: true }));

const lando = async (args: readonly string[], env: Readonly<Record<string, string>> = {}) => {
  const child = Bun.spawn([process.execPath, entry, ...args], {
    cwd: app,
    env: {
      ...process.env,
      LANDO_USER_CONF_ROOT: join(root, "conf"),
      LANDO_USER_DATA_ROOT: join(root, "data"),
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system"),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
};

/** Complete `words`, whose last one is at the cursor. */
const complete = (...words: readonly string[]) =>
  lando(["__internal:complete", "1", "bash", String(words.length), "lando", ...words]);

const START = "lando-completion 1 none\nstart\tStart the current Lando app.\n";

describe("lando __internal:complete", () => {
  test("answers on stdout alone", async () => {
    expect(await complete("star")).toEqual({ code: 0, stdout: START, stderr: "" });
  });

  test("treats every completed word as data, even Lando's own flags and commands", async () => {
    for (const words of [
      ["--version", ""],
      ["--help", ""],
      ["-V", ""],
      ["uninstall", "--yes", ""],
      ["--format", "json", "nope", ""],
      ["__internal:complete", ""],
    ]) {
      const reply = await complete(...words);
      expect(reply).toMatchObject({ code: 0, stderr: "" });
      expect(reply.stdout).toStartWith("lando-completion 1 ");
      expect(reply.stdout).not.toContain("USAGE");
    }
    expect(await readdir(root)).toEqual(["app"]);
  });

  test("a shell that cannot pass an empty word leaves it out", async () => {
    const reply = await lando(["__internal:complete", "1", "powershell", "3", "lando", "start", "--format"]);
    expect(reply).toEqual({
      code: 0,
      stdout: "lando-completion 1 none\ntext\njson\nyaml\nndjson\n",
      stderr: "",
    });
  });

  test.each([
    ["another protocol version", ["2", "bash", "1", "lando", "st"], "protocol version"],
    ["no request", [], "protocol version"],
    ["another shell", ["1", "tcsh", "1", "lando", "st"], "expected one of: bash, zsh, fish, powershell"],
    ["an index past the next word", ["1", "bash", "3", "lando", "st"], "word index"],
    ["the program's own index", ["1", "bash", "0", "lando"], "word index"],
    ["a malformed index", ["1", "bash", "1x", "lando", "st"], "word index"],
  ])("refuses %s on stderr", async (_name, args, message) => {
    const reply = await lando(["__internal:complete", ...args]);
    expect(reply).toMatchObject({ code: 1, stdout: "" });
    expect(reply.stderr).toContain(message);
  });

  test("leaves a finished update's receipt for the next real command", async () => {
    const directory = updateHandoffDir(join(root, "data"));
    await mkdir(directory, { recursive: true });
    const receipt = join(directory, "00000000-0000-0000-0000-000000000001.json");
    await writeFile(receipt, "{}", { mode: 0o600 });
    expect(await complete("star")).toEqual({ code: 0, stdout: START, stderr: "" });
    expect(await Bun.file(receipt).text()).toBe("{}");
  });

  test("completes the app's tasks and services once its index is current", async () => {
    await writeFile(
      join(app, ".lando.yml"),
      [
        "name: completion",
        "services:",
        "  web:",
        "    type: node:22",
        "tooling:",
        "  greet:",
        "    service: web",
        "    cmd: echo hi",
        "    description: Say hi.",
        "",
      ].join("\n"),
    );
    expect((await complete("gree")).stdout).toBe("lando-completion 1 none\n");
    expect((await lando(["app:cache:refresh"])).code).toBe(0);
    expect((await complete("gree")).stdout).toBe("lando-completion 1 none\ngreet\tSay hi.\n");
    expect((await complete("logs", "-s", "")).stdout).toBe("lando-completion 1 none\nweb\n");
  });
});

describe("the reply", () => {
  test("drops a value that would break a line and flattens descriptions", () => {
    expect(
      encodeCompletionReply({
        fallback: "files",
        candidates: [
          { value: "two\nlines" },
          { value: "tab\tbed" },
          { value: "\u001b[31mred" },
          { value: "" },
          { value: "ok", description: "a\tb\r\n\u001b]0;title\u0007 c\u202e" },
        ],
      }),
    ).toBe("lando-completion 1 files\nok\ta b ]0;title c");
  });

  test("bounds the list and each description", () => {
    const lines = encodeCompletionReply({
      fallback: "none",
      candidates: Array.from({ length: 1500 }, (_, index) => ({
        value: `v${index}`,
        description: "é".repeat(500),
      })),
    }).split("\n");
    expect(lines).toHaveLength(1001);
    expect([...(lines[1]?.split("\t")[1] ?? "")]).toHaveLength(160);
  });

  test("a request keeps each word exactly", () => {
    expect(parseCompletionRequest(["1", "zsh", "2", "lando", "a b", "$(x)", "after"])).toEqual({
      kind: "request",
      request: { before: ["a b"], current: "$(x)" },
    });
  });
});

describe("lando completion", () => {
  test.each(["bash", "zsh", "fish", "powershell"] as const)("prints the %s script", async (shell) => {
    expect(await lando(["completion", shell])).toEqual({
      code: 0,
      stdout: `${renderCompletionScript(shell)}\n`,
      stderr: "",
    });
  });

  test("follows $SHELL, and dispatch prints the same script", async () => {
    const env = { SHELL: "/usr/local/bin/fish" };
    const script = renderCompletionScript("fish");
    expect((await lando(["completion"], env)).stdout).toBe(`${script}\n`);
    expect(JSON.parse((await lando(["completion", "--format=json"], env)).stdout)).toMatchObject({
      command: "meta:completion",
      ok: true,
      result: script,
    });
  });

  test.each([
    ["an unsupported shell", ["completion", "nope"], {}],
    ["a $SHELL without a script", ["completion"], { SHELL: "/bin/tcsh" }],
  ])("%s fails with the shells it could print", async (_name, args, env) => {
    if (process.platform === "win32" && args.length === 1) return;
    const { code, stdout } = await lando([...args, "--format=json"], env);
    expect(code).not.toBe(0);
    const { ok, error } = JSON.parse(stdout);
    expect(ok).toBe(false);
    expect(error._tag).toBe("CommandInputValidationError");
    expect(error.remediation).toContain("bash, zsh, fish, powershell, pwsh");
  });

  test("the short name follows commandAliases", async () => {
    await mkdir(join(root, "conf"));
    await writeFile(
      join(root, "conf", "config.yml"),
      "commandAliases:\n  custom:\n    completion: meta:version\n",
    );
    expect((await lando(["completion"])).stdout).not.toContain("lando completion 1");
    expect((await lando(["meta:completion", "bash"])).stdout).toStartWith("# lando completion 1 bash\n");
  });
});
