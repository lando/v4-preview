import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderCompletionScript } from "../../src/cli/completion/adapters.ts";
import { COMPLETION_SHELLS } from "../../src/cli/completion/shells.ts";
import {
  FISH_COMPLETION_STUB,
  POSIX_COMPLETION_STUB,
  POWERSHELL_COMPLETION_STUB,
} from "../../src/cli/completion/stubs.ts";

const posixHost = process.platform !== "win32";
const shellPath = (name: string): string | null => (posixHost ? Bun.which(name) : null);
const quote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

const HOSTILE = "$(touch pwned)";
const HOSTILE_DESCRIPTION = `$(touch pwned) \`touch pwned\` "a" 'b' \\ c:d`;

/** What the fake `lando` replies, by the word at the cursor. */
const REPLIES: Readonly<Record<string, readonly [fallback: string, ...candidates: string[]]>> = {
  star: ["none", `start\t${HOSTILE_DESCRIPTION}`],
  "app:cache:r": ["none", "app:cache:refresh\tRebuild: everything"],
  "--format=j": ["none", "--format=json"],
  "--y": ["none", "--yes\tSkip"],
  tw: ["none", "two words"],
  "--env=tw": ["none", "--env=two words"],
  $: ["none", HOSTILE],
  evil: ["none", HOSTILE],
  it: ["none", "it's"],
  curly: ["none", `it\u2019; ${HOSTILE}; \u2018`],
  netw: ["none", "network.\tProxy"],
  only: ["files"],
  nothing: ["none"],
};

let root: string;
let cwd: string;
let bin: string;
let requests: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lando-shells-")));
  cwd = join(root, "cwd");
  bin = join(root, "bin");
  requests = join(root, "requests");
  await Promise.all([cwd, bin].map((path) => mkdir(path)));
  await Promise.all(["only-file.txt", "nothing-file.txt"].map((name) => writeFile(join(cwd, name), "")));
  await writeFile(requests, "");
});
afterEach(() => rm(root, { recursive: true, force: true }));

const installLando = async () => {
  const scripts = COMPLETION_SHELLS.map(
    (shell) =>
      `  "meta:completion ${shell}") printf '%s\\n' ${quote(renderCompletionScript(shell))}; exit ;;`,
  );
  const replies = Object.entries(REPLIES).map(
    ([word, [fallback, ...candidates]]) =>
      `  ${quote(word)}) printf '%s\\n' ${[`lando-completion 1 ${fallback}`, ...candidates].map(quote).join(" ")} ;;`,
  );
  await writeFile(
    join(bin, "lando"),
    [
      "#!/bin/sh",
      `printf '<%s>' "$@" >> ${quote(requests)}; echo >> ${quote(requests)}`,
      'case "$1 $2" in',
      ...scripts,
      "esac",
      'for word; do :; done; case "$word" in',
      ...replies,
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
};

/** Another program named `lando`, whose output must never run. */
const installImpostor = (output = "touch pwned") =>
  writeFile(join(bin, "lando"), `#!/bin/sh\nprintf '%s\\n' ${quote(output)}\n`, { mode: 0o755 });

const environment = (): Record<string, string> => ({
  PATH: `${bin}:${process.env.PATH}`,
  HOME: root,
  ZDOTDIR: root,
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_DATA_HOME: join(root, "share"),
  XDG_CACHE_HOME: join(root, "cache"),
  TERM: "xterm",
  INPUTRC: "/dev/null",
  LC_ALL: "C.UTF-8",
});

const run = async (cmd: readonly string[]) => {
  const child = Bun.spawn([...cmd], {
    cwd,
    env: environment(),
    stdin: "ignore",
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

const loggedRequests = async (): Promise<readonly string[]> =>
  (await readFile(requests, "utf8")).split("\n").slice(0, -1);
const pwned = () =>
  access(join(cwd, "pwned")).then(
    () => true,
    () => false,
  );

/**
 * Type each line in a real terminal, press Tab at `<Tab>`, and return the arguments the finished
 * line runs with. Reading them from the shell itself checks its quoting along with the completion.
 */
const typeLines = async (cmd: readonly string[], lines: readonly string[]): Promise<readonly string[]> => {
  const results = join(root, "results");
  await writeFile(results, "");
  const read = async () => (await readFile(results, "utf8")).split("\n").slice(0, -1);
  let screen = "";
  const child = Bun.spawn([...cmd], {
    cwd,
    env: environment(),
    terminal: {
      cols: 200,
      rows: 50,
      data: (_terminal, data) => {
        screen += new TextDecoder().decode(data);
      },
    },
  });
  try {
    const enter = async (text: string, count: number) => {
      child.terminal?.write(text);
      const deadline = Date.now() + 15_000;
      while ((await read()).length < count) {
        if (Date.now() > deadline) throw new Error(`no result for ${JSON.stringify(text)}:\n${screen}`);
        await Bun.sleep(10);
      }
    };
    await enter(
      `show() { printf '<%s>' "$@" >> ${quote(results)}; echo >> ${quote(results)}; }; show ready\r`,
      1,
    );
    for (const [index, line] of lines.entries())
      await enter(`${line.replace("<Tab>", "\t")}\u0001show \u0005\r`, index + 2);
    return (await read()).slice(1);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    child.terminal?.close();
  }
};

/** What is typed, the words Lando is asked about, and the arguments the line ends up with. */
const TYPED: readonly (readonly [typed: string, asked: string, result: string])[] = [
  ["lando star<Tab>", "<1><lando><star>", "<lando><start>"],
  ["lando app:cache:r<Tab>", "<1><lando><app:cache:r>", "<lando><app:cache:refresh>"],
  ["lando start --format=j<Tab>", "<2><lando><start><--format=j>", "<lando><start><--format=json>"],
  ["lando star<Tab>next", "<1><lando><star>", "<lando><start><next>"],
  ["lando config get netw<Tab>x", "<3><lando><config><get><netw>", "<lando><config><get><network.x>"],
  ["lando d --env tw<Tab>", "<3><lando><d><--env><tw>", "<lando><d><--env><two words>"],
  ['lando d --env "tw<Tab>', "<3><lando><d><--env><tw>", "<lando><d><--env><two words>"],
  ["lando d --env='tw<Tab>", "<2><lando><d><--env=tw>", "<lando><d><--env=two words>"],
  ["lando d --env=tw<Tab>", "<2><lando><d><--env=tw>", "<lando><d><--env=two words>"],
  ["lando d it<Tab>", "<2><lando><d><it>", "<lando><d><it's>"],
  ["lando d 'it<Tab>", "<2><lando><d><it>", "<lando><d><it's>"],
  ["lando d \\$<Tab>", "<2><lando><d><$>", `<lando><d><${HOSTILE}>`],
  ['lando d "\\$<Tab>', "<2><lando><d><$>", `<lando><d><${HOSTILE}>`],
  ['lando d "a b" --y<Tab>', "<3><lando><d><a b><--y>", "<lando><d><a b><--yes>"],
  ["lando d only<Tab>", "<2><lando><d><only>", "<lando><d><only-file.txt>"],
  ["lando d nothing<Tab>", "<2><lando><d><nothing>", "<lando><d><nothing>"],
];
const typedLines = TYPED.map(([typed]) => typed);
const typedResults = TYPED.map(([, , result]) => result);
const askedBy = (shell: string) => TYPED.map(([, asked]) => `<__internal:complete><1><${shell}>${asked}`);

const profile = async (name: string, lines: readonly string[]): Promise<string> => {
  const path = join(root, name);
  await writeFile(path, `${lines.join("\n")}\n`);
  return path;
};
const INIT_ZSH = "autoload -Uz compinit; compinit -u -D";

// macOS keeps bash 3.2 at /bin/bash, where a user may have installed a newer one too.
const bashes = [...new Set([shellPath("bash"), ...(process.platform === "darwin" ? ["/bin/bash"] : [])])];
const bashSession = async (bash: string | null, lines: readonly string[]) =>
  typeLines(
    [bash as string, "--noprofile", "--rcfile", await profile("bashrc", [POSIX_COMPLETION_STUB]), "-i"],
    lines,
  );

describe.each(bashes)("completion in %s", (bash) => {
  test.skipIf(bash === null)(
    "loads the script at the first Tab, then completes every kind of word",
    async () => {
      await installLando();
      expect(await bashSession(bash, typedLines)).toEqual(typedResults);
      expect(await loggedRequests()).toEqual(["<meta:completion><bash>", ...askedBy("bash")]);
      expect(await pwned()).toBe(false);
    },
    60_000,
  );

  test.skipIf(bash === null)("gives up its registration when another program answers", async () => {
    await installImpostor();
    expect(
      await bashSession(bash, ["lando nothing<Tab>", "lando nothing<Tab>", '"$(complete -p lando 2>&1)"']),
    ).toEqual([
      "<lando><nothing-file.txt>",
      "<lando><nothing-file.txt>",
      expect.stringContaining("no completion"),
    ]);
    expect(await pwned()).toBe(false);
  });
});

const zsh = shellPath("zsh");
describe("completion in zsh", () => {
  test.skipIf(zsh === null).each([
    ["before compinit", [POSIX_COMPLETION_STUB, INIT_ZSH]],
    ["after compinit", [INIT_ZSH, POSIX_COMPLETION_STUB]],
  ])(
    "a profile that loads the stub %s completes every kind of word",
    async (_order, lines) => {
      await installLando();
      await profile(".zshrc", lines);
      expect(await typeLines([zsh as string, "-i"], typedLines)).toEqual(typedResults);
      expect(await loggedRequests()).toEqual(["<meta:completion><zsh>", ...askedBy("zsh")]);
      expect(await pwned()).toBe(false);
    },
    60_000,
  );

  test.skipIf(zsh === null)("a script installed on fpath completes from the first Tab", async () => {
    await installLando();
    await mkdir(join(root, "functions"));
    await writeFile(join(root, "functions", "_lando"), `${renderCompletionScript("zsh")}\n`);
    await profile(".zshrc", [`fpath=(${quote(join(root, "functions"))} $fpath)`, INIT_ZSH]);
    expect(await typeLines([zsh as string, "-i"], ["lando star<Tab>", "lando d it<Tab>"])).toEqual([
      "<lando><start>",
      "<lando><d><it's>",
    ]);
  });

  test.skipIf(zsh === null).each([
    ["another program", undefined],
    ["a later protocol", "#compdef lando\n# lando completion 2 zsh\ntouch pwned"],
  ])("gives up its registration when %s answers", async (_answer, output) => {
    await installImpostor(output);
    await profile(".zshrc", [INIT_ZSH, POSIX_COMPLETION_STUB]);
    expect(
      await typeLines(
        [zsh as string, "-i"],
        ["lando nothing<Tab>", "lando nothing<Tab>", '"${_comps[lando]-unregistered}"'],
      ),
    ).toEqual(["<lando><nothing-file.txt>", "<lando><nothing-file.txt>", "<unregistered>"]);
    expect(await pwned()).toBe(false);
  });
});

const fish = shellPath("fish");
describe("completion in fish", () => {
  const completions = async (lines: readonly string[]) => {
    const stub = await profile("stub.fish", [FISH_COMPLETION_STUB]);
    const script = [
      `source ${quote(stub)}`,
      ...lines.map(
        (line) =>
          `complete -C ${quote(line).replaceAll("'\\''", "\\'").replaceAll("\\$", "\\\\$")}; echo ===`,
      ),
    ];
    const result = await run([fish as string, "--no-config", "-i", "-c", script.join("\n")]);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    return result.stdout.split("===\n").slice(0, -1);
  };

  test.skipIf(fish === null)(
    "loads the script at the first Tab, then completes every kind of word",
    async () => {
      await installLando();
      expect(
        await completions([
          "lando star",
          "lando app:cache:r",
          "lando start --format=j",
          'lando d --env "tw',
          "lando d \\$",
          'lando d "a b" --y',
          "lando d only",
          "lando d nothing",
        ]),
      ).toEqual([
        `start\t${HOSTILE_DESCRIPTION}\n`,
        "app:cache:refresh\tRebuild: everything\n",
        "--format=json\n",
        "two words\n",
        `${HOSTILE}\n`,
        "--yes\tSkip\n",
        "only-file.txt\n",
        "",
      ]);
      expect((await loggedRequests()).slice(0, 2)).toEqual([
        "<meta:completion><fish>",
        "<__internal:complete><1><fish><1><lando><star>",
      ]);
      expect(await loggedRequests()).toContain("<__internal:complete><1><fish><3><lando><d><a b><--y>");
      expect(await pwned()).toBe(false);
    },
  );

  test.skipIf(fish === null)("gives up its registration when another program answers", async () => {
    await installImpostor();
    expect(await completions(["lando nothing", "lando nothing"])).toEqual([
      "nothing-file.txt\n",
      "nothing-file.txt\n",
    ]);
    expect(await pwned()).toBe(false);
  });
});

const pwsh = shellPath("pwsh");
/** A sandboxed PowerShell, such as the snap, has its own temporary directory and cannot run the fake. */
const seesTemporaryFiles = (shell: string): boolean => {
  const directory = mkdtempSync(join(tmpdir(), "lando-pwsh-probe-"));
  try {
    const probe = Bun.spawnSync([shell, "-NoProfile", "-Command", `Test-Path ${quote(directory)}`]);
    return probe.stdout.toString().trim() === "True";
  } finally {
    rmSync(directory, { recursive: true });
  }
};
describe("completion in PowerShell", () => {
  const completions = async (lines: readonly string[]) => {
    const script = [
      POWERSHELL_COMPLETION_STUB,
      "$global:LASTEXITCODE = 7",
      `$replies = foreach ($line in ${lines.map((line) => `'${line.replaceAll("'", "''")}'`).join(",")}) {`,
      "  $reply = [System.Management.Automation.CommandCompletion]::CompleteInput($line, $line.Length, $null)",
      "  , @($reply.CompletionMatches | ForEach-Object { $_.CompletionText; $_.ToolTip })",
      "}",
      "ConvertTo-Json @{ replies = @($replies); exitCode = $global:LASTEXITCODE } -Depth 4 -Compress",
    ].join("\n");
    const result = await run([
      pwsh as string,
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ]);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    return JSON.parse(result.stdout);
  };
  const usable = pwsh !== null && seesTemporaryFiles(pwsh);

  test.skipIf(!usable)(
    "loads the script at the first Tab, then completes every kind of word",
    async () => {
      await installLando();
      expect(
        await completions([
          "lando star",
          "lando app:cache:r",
          'lando d --env "tw',
          "lando d it",
          "lando d evil",
          "lando d curly",
          'lando d "" "a b" --y',
        ]),
      ).toEqual({
        exitCode: 7,
        replies: [
          ["start", HOSTILE_DESCRIPTION],
          ["app:cache:refresh", "Rebuild: everything"],
          ["'two words'", "two words"],
          ["'it''s'", "it's"],
          [`'${HOSTILE}'`, HOSTILE],
          [`'it\u2019\u2019; ${HOSTILE}; \u2018\u2018'`, `it\u2019; ${HOSTILE}; \u2018`],
          ["--yes", "Skip"],
        ],
      });
      expect((await loggedRequests()).at(-1)).toBe(
        "<__internal:complete><1><powershell><4><lando><d><_><a b><--y>",
      );
      expect(await pwned()).toBe(false);
    },
    60_000,
  );

  test.skipIf(!usable)(
    "gives up its registration when another program answers",
    async () => {
      await installImpostor();
      const { replies } = await completions(["lando nothing", "lando nothing"]);
      for (const [text] of replies) expect(text).toEndWith("nothing-file.txt");
      expect(await pwned()).toBe(false);
    },
    60_000,
  );
});

describe("the POSIX stub in a shell that is not interactive", () => {
  const shells = [["sh"], ["dash"], ["ksh"], ["ksh93"], ["mksh"], ["bash"], ["bash", "--posix"], ["zsh"]];
  test.each(shells)("%s %s parses it and defines nothing", async (name, ...flags) => {
    const shell = shellPath(name as string);
    if (shell === null) return;
    await installLando();
    const stub = await profile("stub.sh", [
      POSIX_COMPLETION_STUB,
      "command -v __lando_complete || command -v _lando || echo nothing defined",
    ]);
    expect(await run([shell, ...flags, "-eu", stub])).toEqual({
      code: 0,
      stdout: "nothing defined\n",
      stderr: "",
    });
    expect(await loggedRequests()).toEqual([]);
  });
});
