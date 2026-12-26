import { describe, expect, test } from "bun:test";
import { PassThrough, Readable, Writable } from "node:stream";
import { unansweredToolingInput } from "@lando/landofile/tooling-input";
import { normalizeToolingTask } from "@lando/landofile/tooling-normalize";
import { createBufferedRendererIO, createStdioRendererIO } from "@lando/renderer/io";
import { InteractionCancelledError } from "@lando/sdk/errors";
import { ToolingTaskShape } from "@lando/sdk/schema";
import { InteractionService, type InteractionServiceShape } from "@lando/sdk/services";
import { Effect, Result, Schema } from "effect";
import { askMissingToolingInput, withToolingInputPrompts } from "../../src/cli/tooling-input-prompts.ts";
import { makeInteractionService } from "../../src/interaction/service.ts";
import type { PromptDriver } from "../../src/recipes/prompts/driver.ts";

const DEPLOY = {
  cmd: "deploy",
  flags: {
    word: { default: "bird", prompt: { message: "What is the word?" } },
    note: { prompt: { message: "Any note?" } },
    token: { sensitive: true as const, required: true, prompt: { message: "API token?" } },
    force: { boolean: true, prompt: { message: "Force it?" } },
    quiet: { boolean: true },
  },
  args: {
    target: { required: true, choices: ["dev", "test", "live"], prompt: { message: "Which environment?" } },
  },
} satisfies typeof ToolingTaskShape.Encoded;

const source = { path: "/app/.lando.yml", task: "deploy" };
const request = (authored: typeof ToolingTaskShape.Encoded, argv: ReadonlyArray<string> = []) => {
  const task = Result.getOrThrow(
    normalizeToolingTask("deploy", Schema.decodeUnknownSync(ToolingTaskShape)(authored), source),
  );
  const subject = { name: "deploy", source };
  return {
    subject,
    unanswered: Result.getOrThrow(unansweredToolingInput(subject, task.input, { _tag: "RawArgv", argv })),
  };
};

/** The real prompt service over a scripted terminal: stdin and stderr both report a TTY. */
const terminal = (lines: ReadonlyArray<string>, isTTY = true) => {
  let transcript = "";
  const stderr = Object.assign(
    new Writable({
      write(chunk, _encoding, callback) {
        transcript += String(chunk);
        callback();
      },
    }),
    { isTTY: true },
  );
  const stdin = Object.assign(Readable.from(lines.map((line) => `${line}\n`)), { isTTY });
  return {
    interaction: makeInteractionService({ stdin, stderr, defaultMode: "auto" }),
    transcript: () => transcript,
  };
};

describe("askMissingToolingInput", () => {
  test("asks each missing input with the control its declaration calls for", async () => {
    // Given: Enter accepts the default, Enter skips the optional note, then a secret, yes, and choice 2.
    const { interaction, transcript } = terminal(["", "", "s3cr3t-value", "y", "2"]);
    // When
    const answers = await Effect.runPromise(askMissingToolingInput(interaction)(request(DEPLOY)));
    // Then
    expect(answers).toEqual({
      flags: { word: "bird", token: "s3cr3t-value", force: true },
      args: { target: "test" },
    });
    expect(transcript()).toBe(
      [
        "What is the word? (default: bird): ",
        "Any note? (optional; blank to skip): ",
        "API token?: ",
        "Force it? (y/N): ",
        "Which environment?\n  1) dev\n  2) test\n  3) live\n(value or index): ",
      ].join(""),
    );
  });

  test("asks only for what the invocation left out", async () => {
    // Given
    const { interaction, transcript } = terminal(["live"]);
    // When
    const answers = await Effect.runPromise(
      askMissingToolingInput(interaction)(
        request(DEPLOY, ["--word=owl", "--note=", "--token=s3cr3t-value", "--force=false"]),
      ),
    );
    // Then
    expect(answers).toEqual({ flags: {}, args: { target: "live" } });
    expect(transcript()).toStartWith("Which environment?");
  });

  test("asks a required input again until it has an answer", async () => {
    // Given
    const { interaction, transcript } = terminal(["", "fox"]);
    const authored = { cmd: "word", flags: { word: { required: true, prompt: { message: "Word?" } } } };
    // When
    const answers = await Effect.runPromise(askMissingToolingInput(interaction)(request(authored)));
    // Then
    expect(answers).toEqual({ flags: { word: "fox" }, args: {} });
    expect(transcript()).toBe("Word?: Value is required. Please try again.\nWord?: ");
  });

  test("a switch with a true default answers yes on Enter, and a required one has no default", async () => {
    // Given
    const { interaction, transcript } = terminal(["", "n"]);
    const authored = {
      cmd: "wipe",
      flags: {
        backup: { boolean: true, default: true, prompt: { message: "Back up first?" } },
        wipe: { boolean: true, required: true, prompt: { message: "Wipe the database?" } },
      },
    };
    // When
    const answers = await Effect.runPromise(askMissingToolingInput(interaction)(request(authored)));
    // Then
    expect(answers).toEqual({ flags: { backup: true, wipe: false }, args: {} });
    expect(transcript()).toBe("Back up first? (Y/n): Wipe the database? (y/n): ");
  });

  test("asks nothing when the session is not interactive", async () => {
    // Given: stdin is a pipe, so a read would consume the piped line.
    const { interaction, transcript } = terminal(["fox"], false);
    // When
    const answers = await Effect.runPromise(askMissingToolingInput(interaction)(request(DEPLOY)));
    // Then
    expect(answers).toEqual({ flags: {}, args: {} });
    expect(transcript()).toBe("");
  });

  test("reports a cancelled question as missing input that names how to pass it", async () => {
    // Given
    const cancelled: InteractionServiceShape = InteractionService.of({
      ...terminal([]).interaction,
      isInteractive: Effect.succeed(true),
      promptAll: () =>
        Effect.fail(new InteractionCancelledError({ message: "Prompt cancelled.", remediation: "Retry." })),
    });
    // When
    const result = await Effect.runPromise(
      askMissingToolingInput(cancelled)(request(DEPLOY, ["--word=owl"])).pipe(Effect.result),
    );
    // Then
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "ToolingInputError",
        tool: "deploy",
        source,
        message: "Input for lando deploy was not given: the question was cancelled.",
        remediation:
          "Run lando deploy again and answer, or pass --note <value>, --token <value>, --force, <target> on the command line.",
      },
    });
  });
});

describe("askMissingToolingInput with a rich prompt driver", () => {
  /** A raw-capable terminal, and a driver that, like OpenTUI, renders text and lists but not secrets or yes/no. */
  const richTerminal = (typed: string, driverAnswers: Readonly<Record<string, string>> = {}) => {
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode(mode: boolean) {
        stdin.isRaw = mode;
        return stdin;
      },
    });
    const stderr = Object.assign(new PassThrough(), { isTTY: true });
    stdin.write(typed);
    const driverAsked: string[] = [];
    const declines = (type: string) => type === "secret" || type === "confirm";
    const driver: PromptDriver = {
      declines,
      readRaw: async (request) => {
        driverAsked.push(request.prompt.name);
        if (declines(request.prompt.type)) throw new Error(`driver declines ${request.prompt.type}`);
        return driverAnswers[request.prompt.name] ?? "";
      },
    };
    const interaction = makeInteractionService({
      stdin,
      stderr,
      defaultMode: "auto",
      resolveDriver: async () => driver,
    });
    return { interaction, stdin, driverAsked };
  };

  test("a batch with a masked question asks every question through line input, in typed order", async () => {
    // Given: the token, the switch, and the environment typed ahead before the first question.
    const { interaction, driverAsked } = richTerminal("s3cr3t-value\ry\n2\n", { "args.target": "live" });
    const authored = {
      cmd: "deploy",
      flags: {
        token: { sensitive: true as const, required: true, prompt: { message: "API token?" } },
        force: { boolean: true, required: true, prompt: { message: "Force it?" } },
      },
      args: {
        target: {
          required: true,
          choices: ["dev", "test", "live"],
          prompt: { message: "Which environment?" },
        },
      },
    };
    // When
    const answers = await Effect.runPromise(askMissingToolingInput(interaction)(request(authored)));
    // Then: the rich driver never reads stdin beside the line reader.
    expect(answers).toEqual({ flags: { token: "s3cr3t-value", force: true }, args: { target: "test" } });
    expect(driverAsked).toEqual([]);
  });

  test("input typed ahead past a line-input batch stays on stdin for the driver's next batch", async () => {
    // Given: the token and an answer meant for the next batch arrive in one chunk.
    const { interaction, stdin } = richTerminal("s3cr3t-value\rowl\n");
    const authored = {
      cmd: "deploy",
      flags: { token: { sensitive: true as const, required: true, prompt: { message: "API token?" } } },
    };
    // When
    const answers = await Effect.runPromise(askMissingToolingInput(interaction)(request(authored)));
    // Then: the next reader, which may be the driver reading stdin itself, still gets the rest.
    expect(answers).toEqual({ flags: { token: "s3cr3t-value" }, args: {} });
    expect(String(stdin.read())).toBe("owl\n");
  });

  test("a batch the driver renders whole leaves typed-ahead input on stdin", async () => {
    // Given
    const { interaction, stdin, driverAsked } = richTerminal("unrelated\n", {
      "flags.word": "owl",
      "args.target": "live",
    });
    const authored = {
      cmd: "deploy",
      flags: { word: { default: "bird", prompt: { message: "What is the word?" } } },
      args: {
        target: {
          required: true,
          choices: ["dev", "test", "live"],
          prompt: { message: "Which environment?" },
        },
      },
    };
    // When
    const answers = await Effect.runPromise(askMissingToolingInput(interaction)(request(authored)));
    // Then
    expect(answers).toEqual({ flags: { word: "owl" }, args: { target: "live" } });
    expect(driverAsked).toEqual(["flags.word", "args.target"]);
    expect(String(stdin.read())).toBe("unrelated\n");
  });

  test("a tooling batch with a boolean switch and no secret stays on a confirm-capable rich driver", async () => {
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode(mode: boolean) {
        stdin.isRaw = mode;
        return stdin;
      },
    });
    const stderr = Object.assign(new PassThrough(), { isTTY: true });
    const driverAsked: string[] = [];
    const driver: PromptDriver = {
      declines: (type) => type === "secret",
      supportsOmission: true,
      readRaw: async (request) => {
        driverAsked.push(request.prompt.name);
        return request.prompt.type === "confirm" ? "y" : "owl";
      },
    };
    const interaction = makeInteractionService({
      stdin,
      stderr,
      defaultMode: "auto",
      resolveDriver: async () => driver,
    });
    const authored = {
      cmd: "deploy",
      flags: {
        word: { default: "bird", prompt: { message: "What is the word?" } },
        force: { boolean: true, default: false, prompt: { message: "Force it?" } },
      },
    };
    const answers = await Effect.runPromise(askMissingToolingInput(interaction)(request(authored)));
    expect(answers).toEqual({ flags: { word: "owl", force: true }, args: {} });
    expect(driverAsked).toEqual(["flags.word", "flags.force"]);
  });
});

describe("withToolingInputPrompts", () => {
  const { interaction } = terminal([]);
  const offered = (input: Parameters<typeof withToolingInputPrompts>[0], provide = true) => {
    const effect = withToolingInputPrompts(input, (ask) => Effect.succeed(ask !== undefined));
    return Effect.runPromise(
      provide ? effect.pipe(Effect.provideService(InteractionService, interaction)) : effect,
    );
  };

  test("offers questions only to a human run that owns the process terminal", async () => {
    // Given
    const stdio = { io: createStdioRendererIO() };
    const embedded = { io: createBufferedRendererIO({ isTTY: true }) };
    // When / Then
    expect(await offered({ human: true, context: undefined })).toBe(true);
    expect(await offered({ human: true, context: stdio })).toBe(true);
    expect(await offered({ human: false, context: stdio })).toBe(false);
    expect(await offered({ human: true, context: embedded })).toBe(false);
    expect(await offered({ human: true, context: stdio }, false)).toBe(false);
  });
});

test("hides the answer to an input named for tokens unless the name counts them", async () => {
  // Given
  const names = ["github-tokens", "refresh-tokens", "session-tokens", "NPM_TOKENS", "max-tokens"];
  const flags = Object.fromEntries(names.map((name) => [name, { prompt: { message: `${name}?` } }]));
  const asked: string[] = [];
  const interaction: InteractionServiceShape = InteractionService.of({
    ...terminal([]).interaction,
    isInteractive: Effect.succeed(true),
    promptAll: (specs) =>
      Effect.sync(() => {
        for (const spec of specs) asked.push(`${spec.message} ${spec.type}`);
        return {};
      }),
  });
  // When
  await Effect.runPromise(askMissingToolingInput(interaction)(request({ cmd: "login", flags })));
  // Then
  expect(asked).toEqual([
    "github-tokens? secret",
    "refresh-tokens? secret",
    "session-tokens? secret",
    "NPM_TOKENS? secret",
    "max-tokens? text",
  ]);
});
