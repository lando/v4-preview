import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Drives the source CLI on a real pseudo-terminal: a tooling prompt is a conversation with the
 * terminal that owns stdin, which neither a piped child nor an in-process invocation has.
 */
const lando = join(import.meta.dir, "../../bin/lando.ts");
const LANDOFILE = `name: tooling-prompts
tooling:
  deploy:
    service: ":host"
    flags:
      word:
        default: bird
        prompt:
          message: What is the word?
      token:
        sensitive: true
        required: true
        prompt:
          message: API token?
      force:
        boolean: true
        prompt:
          message: Force it?
    args:
      target:
        required: true
        choices: [dev, test, live]
        prompt:
          message: Which environment?
    cmd: echo "word={{ flags.word }} token={{ flags.token }} force={{ default(flags.force, 'unset') }} target={{ args.target }}"
`;
// termios ECHO, the local flag raw mode clears, on Linux and macOS.
const ECHO = 0x8;

let root: string;
let app: string;
let env: Record<string, string | undefined>;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-tooling-prompts-"));
  app = join(root, "app");
  await mkdir(app);
  await writeFile(join(app, ".lando.yml"), LANDOFILE);
  env = {
    ...process.env,
    CI: "",
    TERM: "xterm-256color",
    // Line-mode questions keep the transcript free of full-screen control sequences.
    LANDO_NO_OPENTUI_PROMPTS: "1",
    LANDO_USER_CONF_ROOT: join(root, "config"),
    LANDO_USER_DATA_ROOT: join(root, "data"),
    LANDO_USER_CACHE_ROOT: join(root, "cache"),
  };
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

interface Step {
  readonly wait: string;
  readonly send: string;
  /** Send only once the terminal has stopped echoing, as a person typing a secret would see. */
  readonly masked?: true;
}

const converse = async (args: ReadonlyArray<string>, steps: ReadonlyArray<Step>, environment = env) => {
  const decoder = new TextDecoder();
  let output = "";
  let next = 0;
  const pending: Promise<void>[] = [];
  const answer = async (terminal: Bun.Terminal, step: Step): Promise<void> => {
    for (let waited = 0; step.masked === true && (terminal.localFlags & ECHO) !== 0; waited += 10) {
      if (waited > 5000) throw new Error("The terminal kept echoing before a masked answer.");
      await Bun.sleep(10);
    }
    terminal.write(step.send);
  };
  const child = Bun.spawn({
    cmd: [process.execPath, "--no-env-file", lando, "--trust-project", ...args],
    cwd: app,
    env: environment,
    terminal: {
      cols: 100,
      rows: 30,
      data: (terminal, chunk) => {
        output += decoder.decode(chunk, { stream: true });
        const step = steps[next];
        if (step === undefined || !output.includes(step.wait)) return;
        next++;
        pending.push(answer(terminal, step));
      },
    },
  });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 45_000);
  try {
    const code = await child.exited;
    await Promise.all(pending);
    return { code, output, answered: next };
  } finally {
    clearTimeout(deadline);
    child.terminal?.close();
  }
};

test.skipIf(process.platform === "win32")(
  "asks for missing input on a terminal, masks a sensitive answer, and redacts it afterwards",
  async () => {
    // Given / When: Enter accepts the default word; the token is typed; yes; the second choice.
    const { code, output, answered } = await converse(
      ["deploy"],
      [
        { wait: "What is the word? (default: bird): ", send: "\r" },
        { wait: "API token?: ", send: "s3cr3t-value\r", masked: true },
        { wait: "Force it? (y/N): ", send: "y\r" },
        { wait: "(value or index): ", send: "2\r" },
      ],
    );
    // Then
    expect(answered, output).toBe(4);
    expect(output).toContain("word=bird token=[redacted] force=true target=test");
    expect(output).not.toContain("s3cr3t-value");
    expect(code, output).toBe(0);
  },
  60_000,
);

test.skipIf(process.platform === "win32")(
  "a supplied value is not asked for, even on a terminal",
  async () => {
    // Given / When
    const { code, output } = await converse(
      ["deploy", "--word=owl", "--token=s3cr3t-value", "--force=false", "live"],
      [],
    );
    // Then
    expect(output).toContain("word=owl token=[redacted] force=false target=live");
    expect(output).not.toMatch(/What is the word\?|API token\?|Force it\?|Which environment\?/u);
    expect(code, output).toBe(0);
  },
  60_000,
);

test.skipIf(process.platform === "win32").each([
  { label: "CI", arguments: ["deploy", "dev"], ci: "1" },
  { label: "JSON output", arguments: ["--format=json", "deploy", "dev"], ci: "0" },
])(
  "does not ask on a terminal when $label is selected",
  async ({ arguments: args, ci }) => {
    const { code, output } = await converse(args, [], { ...env, CI: ci });
    expect(output).toContain("Missing required flag token.");
    expect(output).not.toMatch(/What is the word\?|API token\?/u);
    expect(code, output).toBe(1);
  },
  60_000,
);
