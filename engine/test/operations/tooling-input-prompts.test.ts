import { expect, test } from "bun:test";
import { authoredInvocationSites } from "@lando/landofile/compiled-sites";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { ToolingInputError } from "@lando/sdk/errors";
import {
  ToolingInputRevision,
  type ToolingInputValues,
  type ToolingInvocationInput,
  type ToolingTaskShape,
} from "@lando/sdk/schema";
import { Effect, Layer } from "effect";
import { runBunShellTooling } from "../../src/operations/tooling-bun-script.ts";
import {
  type AskMissingToolingInput,
  admitToolingTask,
} from "../../src/operations/tooling-input-admission.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";
import {
  approvedScriptFixture,
  scriptHostLayer,
  withBunScript,
  withScriptOutput,
} from "./tooling-bun-script-support.ts";

const WORD: ToolingTaskShape = {
  cmd: "/app/word.sh",
  flags: {
    word: { alias: "w", default: "bird", prompt: { message: "What is the word?" } },
    loud: { boolean: true },
  },
  args: { target: { required: true, choices: ["dev", "prod"], prompt: { message: "Which environment?" } } },
};

/** Records what admission asks for and answers from a fixed set. */
const scripted = (answers: ToolingInputValues) => {
  const asked: Array<{ readonly tool: string; readonly flags: string[]; readonly args: string[] }> = [];
  const ask: AskMissingToolingInput = ({ subject, unanswered }) =>
    Effect.sync(() => {
      asked.push({
        tool: subject.name,
        flags: unanswered.flags.map(({ name, prompt }) => `${name}: ${prompt.message}`),
        args: unanswered.args.map(({ name, prompt }) => `${name}: ${prompt.message}`),
      });
      return answers;
    });
  return { ask, asked };
};

const admit = (
  task: ToolingTaskShape,
  input: ToolingInvocationInput,
  options: {
    readonly askMissingInput?: AskMissingToolingInput;
    readonly expectedInputRevision?: ToolingInputRevision;
  } = {},
) =>
  admitToolingTask({
    name: "word",
    task,
    input,
    source: { path: "/app/.lando.yml", task: "word" },
    sites: authoredInvocationSites(task, "/app/.lando.yml"),
    ...options,
  }).pipe(Effect.result);

test("asks for the inputs the invocation left out and forwards the answers", async () => {
  // Given
  const { ask, asked } = scripted({ flags: { word: "fox" }, args: { target: "prod" } });
  // When
  const result = await Effect.runPromise(
    admit(WORD, { _tag: "RawArgv", argv: [] }, { askMissingInput: ask }),
  );
  // Then
  expect(asked).toEqual([
    { tool: "word", flags: ["word: What is the word?"], args: ["target: Which environment?"] },
  ]);
  expect(result).toMatchObject({
    _tag: "Success",
    success: { values: { flags: { word: "fox" }, args: { target: "prod" } }, argv: ["--word=fox", "prod"] },
  });
});

test("a supplied value is never asked for", async () => {
  // Given
  const { ask, asked } = scripted({ flags: { word: "fox" }, args: { target: "prod" } });
  // When
  const partial = await Effect.runPromise(
    admit(WORD, { _tag: "RawArgv", argv: ["-w", "owl"] }, { askMissingInput: ask }),
  );
  const complete = await Effect.runPromise(
    admit(
      WORD,
      { _tag: "NamedMaps", flags: { word: "" }, args: { target: "dev" } },
      { askMissingInput: ask },
    ),
  );
  // Then
  expect(asked).toEqual([{ tool: "word", flags: [], args: ["target: Which environment?"] }]);
  expect(partial).toMatchObject({ _tag: "Success", success: { argv: ["--word=owl", "prod"] } });
  expect(complete).toMatchObject({ _tag: "Success", success: { argv: ["--word=", "dev"] } });
});

test("without a way to ask, the default is used and a missing required input is refused", async () => {
  // Given / When
  const defaulted = await Effect.runPromise(admit(WORD, { _tag: "RawArgv", argv: ["dev"] }));
  const missing = await Effect.runPromise(admit(WORD, { _tag: "RawArgv", argv: [] }));
  // Then
  expect(defaulted).toMatchObject({ _tag: "Success", success: { argv: ["--word=bird", "dev"] } });
  expect(missing).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ToolingInputError", field: "target", message: "Missing required argument target." },
  });
});

test("an unanswered question leaves the default and the missing-input refusal in place", async () => {
  // Given
  const { ask } = scripted({ flags: {}, args: {} });
  // When
  const result = await Effect.runPromise(
    admit(WORD, { _tag: "RawArgv", argv: [] }, { askMissingInput: ask }),
  );
  // Then
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ToolingInputError", field: "target" } });
});

test.each([
  { label: "an unknown flag", task: WORD, argv: ["--other"], options: {} },
  { label: "an invalid supplied choice", task: WORD, argv: ["staging"], options: {} },
  { label: "a disabled task", task: { ...WORD, disabled: true }, argv: [], options: {} },
  {
    label: "a stale input revision",
    task: WORD,
    argv: [],
    options: { expectedInputRevision: ToolingInputRevision.make("stale") },
  },
])("asks nothing for $label", async ({ task, argv, options }) => {
  // Given
  const { ask, asked } = scripted({ flags: { word: "fox" }, args: { target: "prod" } });
  // When
  const result = await Effect.runPromise(
    admit(task, { _tag: "RawArgv", argv }, { ...options, askMissingInput: ask }),
  );
  // Then
  expect(result._tag).toBe("Failure");
  expect(asked).toEqual([]);
});

test("a failed question fails admission with its own error", async () => {
  // Given
  const cancelled = new ToolingInputError({
    message: "Input for lando word was not given: the question was cancelled.",
    tool: "word",
    remediation: "Run lando word again and answer.",
  });
  // When
  const result = await Effect.runPromise(
    admit(WORD, { _tag: "RawArgv", argv: [] }, { askMissingInput: () => Effect.fail(cancelled) }),
  );
  // Then
  expect(result).toMatchObject({ _tag: "Failure", failure: cancelled });
});

test("a sensitive answer is protected before binding can report on it", async () => {
  // Given
  const redaction = makeRedactionService();
  const task: ToolingTaskShape = {
    cmd: "deploy",
    flags: { note: { sensitive: true, prompt: { message: "Deploy note?" } } },
    args: { target: { choices: ["dev"], prompt: { message: "Which environment?" } } },
  };
  const { ask } = scripted({ flags: { note: "private-note" }, args: { target: "not-a-choice" } });
  // When
  const refused = await Effect.runPromise(
    admit(task, { _tag: "RawArgv", argv: [] }, { askMissingInput: ask }).pipe(
      Effect.provideService(RedactionService, redaction),
    ),
  );
  const admitted = await Effect.runPromise(
    admit(task, { _tag: "RawArgv", argv: ["dev"] }, { askMissingInput: ask }),
  );
  // Then
  expect(refused).toMatchObject({ _tag: "Failure", failure: { _tag: "ToolingInputError", field: "target" } });
  expect(JSON.stringify(refused)).not.toContain("private-note");
  const redactor = await Effect.runPromise(redaction.forProfile("secrets", { sourceEnv: {} }));
  expect(redactor.redactString("note=private-note")).toBe("note=[redacted]");
  expect(admitted).toMatchObject({ _tag: "Success", success: { redactionTokens: ["private-note"] } });
});

test("a script that declares a prompt receives the answer by name and keeps its own argv", async () => {
  // Given
  const script = [
    "# ---",
    "# flags:",
    "#   tone:",
    "#     default: welcome",
    "#     prompt:",
    "#       message: Which tone?",
    "# args:",
    "#   name:",
    "#     required: true",
    "# ---",
    `bun -e 'console.log(JSON.stringify({argv: process.argv.slice(1), input: JSON.parse(process.env.LANDO_INPUT), tone: process.env.LANDO_FLAG_TONE}))' -- "$1"`,
  ].join("\n");
  const { ask, asked } = scripted({ flags: { tone: "formal" }, args: {} });
  await withBunScript(script, async (root) => {
    const run = (askMissingInput?: AskMissingToolingInput) =>
      Effect.runPromise(
        withScriptOutput(
          runBunShellTooling(
            {
              name: "probe",
              input: { _tag: "RawArgv", argv: ["Ada"] },
              ...(askMissingInput === undefined ? {} : { askMissingInput }),
            },
            root,
          ),
          (env, args) => ({
            stdout: JSON.stringify({
              argv: args,
              input: JSON.parse(env.LANDO_INPUT ?? ""),
              tone: env.LANDO_FLAG_TONE,
            }),
          }),
        ).pipe(
          Effect.provide(approvedScriptFixture(root)),
          Effect.provide(Layer.merge(scriptHostLayer, testEnvironmentResolverLayer)),
        ),
      );
    // When
    const answered = await run(ask);
    const unasked = await run();
    // Then
    expect(asked).toEqual([{ tool: "probe", flags: ["tone: Which tone?"], args: [] }]);
    expect(JSON.parse(answered?.stdout ?? "")).toEqual({
      argv: ["Ada"],
      input: { flags: { tone: "formal" }, args: { name: "Ada" } },
      tone: "formal",
    });
    expect(JSON.parse(unasked?.stdout ?? "")).toMatchObject({ input: { flags: { tone: "welcome" } } });
  });
});
