import { realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chmodTreeUserWritable } from "@lando/engine/operations/uninstall-runtime-dir";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { isPathWithin } from "@lando/paths";
import { createBufferedRendererIO, createStdioRendererIO } from "@lando/renderer/io";
import {
  annotateFailureRole,
  failureDefectCause,
  mapFailures,
  mergeFailure,
} from "@lando/sdk/command-result";
import {
  type FetchProps,
  type ScenarioProps,
  Transcript,
  type TranscriptFrame,
} from "@lando/sdk/docs/components";
import {
  FileIoError,
  FileNotFoundError,
  GuideFixtureNotFoundError,
  GuideFixtureSymlinkError,
  NotImplementedError,
} from "@lando/sdk/errors";
import { FileSystem, type FileSystemError, type LandoEvent } from "@lando/sdk/services";
import { Cause, Clock, Console, Context, DateTime, Effect, Exit, Schema, type Scope, Stream } from "effect";
import { initSpec } from "../cli/command-specs/apps-init.ts";
import { resolveInitDestination } from "../cli/commands/init-destination";
import { flagDefinitionsByToken, specOwnerPolicy, splitCommandTokens } from "../cli/invocation-parse";
import { formatFlagDefsForCommand } from "../cli/spec/format-capabilities";
import { type GuideCommandSyntaxError, guideCommandArgv } from "../docs/guide-compiler/command-argv.ts";
import { RECIPE_FIXTURE_FILE_NAME } from "../docs/guide-compiler/fixtures.ts";
import { encodeVariantPair, encodeVariantString, variantFileSuffix } from "../docs/variant.ts";
import { withInteractionServiceOverride } from "../interaction/testing-override";
import type { AuthoringEvidence } from "../runtime/invocation-context";
import { makeTestInteractionService } from "./interaction";
import { makeScenarioCapture } from "./scenario-capture.ts";
import { trackScenarioDownloads } from "./scenario-downloads.ts";
import {
  ScenarioFetchError,
  readScenarioCa,
  requestScenarioRoute,
  resolveFetchUrl,
} from "./scenario-fetch.ts";
import { ScenarioOwnershipError, checkScenarioOwnership, isPermissionDenied } from "./scenario-ownership.ts";
import { errorTagFromStderr, scenarioChild, startScenarioProcess } from "./scenario-process";
import { ScenarioProcessError } from "./scenario-process-error";
import { makeScenarioProvider } from "./scenario-provider.ts";
import { SERVICE_LOGS_TIMEOUT_MS } from "./scenario-service-logs";
import { sanitizeTranscriptValue } from "./scenario-transcript-sanitizer.ts";
import { type TestRuntime, makeTestRuntime } from "./test-runtime";

const repoRoot = resolve(dirname(realpathSync(fileURLToPath(import.meta.url))), "../../..");

export { ScenarioProcessError } from "./scenario-process-error";

/**
 * Scenario runner layer used by generated guide tests.
 * `scenario` runs against the source test harness, while `e2e` runs the compiled binary.
 */
export type ScenarioContextLayer = "scenario" | "e2e";

type ScenarioRunnerKind = "scenario" | "e2e" | "testOnlyFake";

/**
 * Variable value made available to a scenario.
 * `display` can carry the reader-facing value when it differs from the raw value.
 */
export interface ScenarioVariable {
  /** Raw value passed to scenario code. */
  readonly value: string;
  /** Optional display value for documentation output. */
  readonly display?: string;
}

/**
 * Captured result from a scenario CLI invocation.
 * It includes normalized command arguments, captured streams, exit status, and recorded events.
 */
export interface ScenarioRunResult {
  /** Optional SDK error tag parsed from command stderr. */
  readonly _tag?: string;
  /** Command arguments after removing a leading `lando`, when present. */
  readonly command: ReadonlyArray<string>;
  /** Captured standard output. */
  readonly stdout: string;
  /** Captured standard error. */
  readonly stderr: string;
  /** Process exit code or in-process command status. */
  readonly exitCode: number;
  /** Signal reported by the child process, when it was terminated by a signal. */
  readonly signal?: NodeJS.Signals | number;
  /** Redacted events this invocation published; empty for child runs. */
  readonly events: ReadonlyArray<LandoEvent>;
}

/**
 * Options applied to a scenario CLI run.
 * Answers are appended to init commands as `--answer=name=value` flags.
 */
export interface ScenarioRunOptions {
  /** Prompt answers keyed by prompt name. */
  readonly answers?: Readonly<Record<string, string>>;
  /** Working directory for this run only. Defaults to the scenario's current working directory. */
  readonly cwd?: string;
  /** Enter a scenario-local directory after a successful command such as create. */
  readonly enter?: string;
  /** Hard timeout for a compiled CLI child. */
  readonly timeoutMs?: number;
  /**
   * Environment overrides for this run only. A value starting with `./` or `../` resolves
   * against the scenario's `testDir`, where `<UseFixture>` copies fixtures.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface ScenarioStartOptions {
  /** Keep stdin open for writes. The default is EOF at spawn. */
  readonly stdin?: "pipe";
  /**
   * Environment overrides for this child only, applied after the scenario
   * child's scrubbed base environment so an explicitly named variable
   * reaches a host-only source child too. A value of `undefined` removes
   * the variable.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface ScenarioCliProcess {
  readonly command: readonly string[];
  /** Write and flush bytes to the child's input. */
  readonly write: (text: string) => Effect.Effect<void, ScenarioProcessError>;
  /** Send EOF. Repeated calls are safe. */
  readonly closeInput: Effect.Effect<void>;
  /** Find the first matching stdout line since spawn, with a bounded wait. */
  readonly stdoutLine: (
    matches: (line: string) => boolean,
    options?: { readonly timeoutMs?: number },
  ) => Effect.Effect<string, ScenarioProcessError>;
  /** Await exit and output, recording a run frame at most once. */
  readonly result: Effect.Effect<ScenarioRunResult, ScenarioProcessError>;
}

/**
 * Input accepted by the guide `<Inspect>` helper.
 * It records a file, JSON file, event list, or last command output into the transcript.
 */
export interface ScenarioInspectProps {
  /** Text file path, relative to the scenario test directory. */
  readonly file?: string;
  /** JSON file path, relative to the scenario test directory. */
  readonly json?: string;
  /** Records the scenario event list when true. */
  readonly events?: true;
  /** Records the last run frame's stdout when true or when no other target is set. */
  readonly output?: true;
}

/**
 * Transcript frame shape emitted by scenario actions.
 * The concrete frame schema comes from the SDK docs component contract.
 */
export type ScenarioTranscriptFrame = TranscriptFrame;

/**
 * Mutable transcript buffer for a running scenario.
 * Frames are skipped while the context is inside `hidden` execution.
 */
export interface ScenarioTranscript {
  /** Frames recorded so far for this scenario. */
  readonly frames: ReadonlyArray<ScenarioTranscriptFrame>;
  /**
   * Appends a frame unless transcript recording is hidden.
   * @param frame Frame to add to the scenario transcript.
   * @returns An effect that records the frame.
   */
  readonly append: (frame: ScenarioTranscriptFrame) => Effect.Effect<void>;
}

/**
 * Fixture helpers available to guide scenarios.
 * Fixtures are copied into the scenario temp directory and become the working directory.
 */
export interface ScenarioFixtures {
  /**
   * Copies a named fixture into the scenario temp directory.
   * @param name Fixture directory name under the guide fixture search paths.
   * @returns The copied fixture path inside the scenario temp directory.
   */
  readonly use: (
    name: string,
  ) => Effect.Effect<string, GuideFixtureNotFoundError | GuideFixtureSymlinkError | FileSystemError>;
}

/**
 * Runtime state and helpers for one executable guide scenario.
 * The context owns a temp directory, records transcript frames, and exposes CLI, fixture, inspect, and hidden execution helpers.
 */
export interface ScenarioContext {
  /** Guide identifier used for transcript and fixture paths. */
  readonly guideId: string;
  /** Scenario identifier used for transcript output. */
  readonly scenarioId: string;
  /** Runner layer selected for the scenario. */
  readonly layer: ScenarioContextLayer;
  /** Whether the generated guide scenario is reader-visible. */
  readonly render: boolean;
  /** Selected axis values, empty for a guide without variants. */
  readonly variant: Readonly<Record<string, string>>;
  /** Temporary directory that contains the scenario workspace. */
  readonly testDir: string;
  /** Deterministic runtime services available to the scenario. */
  readonly runtime: TestRuntime;
  /** Scenario variables keyed by variable name. */
  readonly vars: Map<string, ScenarioVariable>;
  /** Scenario-local JSON captures used by generated hidden commands. */
  readonly capture: ReturnType<typeof makeScenarioCapture>;
  /**
   * Runs a Lando CLI command in the current scenario working directory.
   * @param command Command string or pre-split argv. A leading `lando` is ignored.
   * @param options Optional prompt answers for init commands.
   * @returns The captured command result and records a run frame.
   */
  readonly runCli: (
    command: string | ReadonlyArray<string>,
    options?: ScenarioRunOptions,
  ) => Effect.Effect<ScenarioRunResult, unknown>;
  /**
   * Starts a real CLI child in the current scenario working directory. Default-layer
   * dialogues must be host-only: roots isolate state, not access to host providers.
   */
  readonly startCli: (
    command: string | ReadonlyArray<string>,
    options?: ScenarioStartOptions,
  ) => Effect.Effect<ScenarioCliProcess, ScenarioProcessError | GuideCommandSyntaxError, Scope.Scope>;
  /**
   * Rejects shell commands, which are not implemented for guide scenarios.
   * @param command Shell command from a guide `<Run shell="...">` block.
   * @returns A failed effect with `NotImplementedError`.
   */
  readonly shell: (command: string) => Effect.Effect<never, NotImplementedError>;
  /**
   * Records read-only scenario state into the transcript.
   * @param props Target to inspect, such as file, JSON, events, or output.
   * @returns An effect that appends an inspect frame.
   */
  readonly inspect: (props: ScenarioInspectProps) => Effect.Effect<void>;
  /**
   * Runs an effect with transcript recording suppressed.
   * @param effect Effect to run without reader-visible transcript frames.
   * @returns The wrapped effect with hidden depth restored afterward.
   */
  readonly hidden: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** Registers a cleanup step and returns the checkpoint to take at its authored position. */
  readonly deferCleanup: <R = never>(
    actions: ReadonlyArray<Effect.Effect<unknown, unknown, R>>,
    hidden: boolean,
  ) => Effect.Effect<() => void, never, Scope.Scope | R>;
  /**
   * Redacted events published by every in-process CLI invocation in this scenario, in order.
   * Child invocations do not contribute events.
   */
  readonly events: ReadonlyArray<LandoEvent>;
  /** Transcript buffer for this scenario. */
  readonly transcript: ScenarioTranscript;
  /** Fixture helpers for this scenario. */
  readonly fixtures: ScenarioFixtures;
}

/**
 * Effect service tag for the active scenario context.
 * Scenario bodies receive this service automatically from `withScenarioContext` and factory runners.
 */
export const ScenarioContext = Context.Service<ScenarioContext>("@lando/core/ScenarioContext");

/**
 * Options used to create a scenario context.
 * Callers identify the guide and scenario, then may override rendering, variables, runtime, or CLI execution.
 */
export interface WithScenarioContextOptions {
  readonly repositoryRoot?: string;
  /** Guide identifier for fixtures and transcript output. */
  readonly guideId: string;
  /** Scenario identifier for temp directory and transcript output. */
  readonly scenarioId: string;
  /** Compiler-selected axis values for this execution. */
  readonly variant?: Readonly<Record<string, string>>;
  /** Whether the scenario should be marked reader-visible in transcripts. Defaults to true. */
  readonly render?: boolean;
  /** Faults to inject into this scenario's in-memory provider. */
  readonly faults?: NonNullable<ScenarioProps["faults"]>;
  /** In-memory scenario provider project-user mapping option. */
  readonly projectUserMapping?: ScenarioProps["projectUserMapping"];
  /** Variables available to scenario code. */
  readonly vars?: ReadonlyMap<string, ScenarioVariable>;
  /** Runtime services to expose through the context. Defaults to provider bootstrap test runtime. */
  readonly runtime?: TestRuntime;
  /** Complete child environment for compiled CLI scenarios. Defaults to the inherited environment. */
  readonly e2eEnv?: Readonly<Record<string, string | undefined>>;
  /**
   * Optional CLI runner override used instead of the built-in runners.
   * @param command Parsed command arguments after scenario command normalization.
   * @param options Run options passed by the scenario.
   * @returns A promise for the command result to record.
   */
  readonly runCli?: (
    command: ReadonlyArray<string>,
    options?: ScenarioRunOptions,
  ) => Promise<ScenarioRunResult>;
}

// A string command means the argv a POSIX shell gives it, the same reading the guide compiler emits.
const parseCommand = (
  command: string | ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, GuideCommandSyntaxError> => {
  if (typeof command !== "string") return Effect.succeed(withoutLandoPrefix(command));
  return Effect.fromResult(guideCommandArgv(command)).pipe(Effect.map(withoutLandoPrefix));
};

const withoutLandoPrefix = (argv: ReadonlyArray<string>): ReadonlyArray<string> =>
  argv[0] === "lando" || argv[0] === "lando4" ? argv.slice(1) : argv;

const shellNotImplemented = (command: string): NotImplementedError =>
  new NotImplementedError({
    message: `<Run shell="${command}"> is not implemented`,
    commandId: "guide.run.shell",
    remediation: 'Use `<Run command="…">` for guide scenarios. Shell runners are not supported.',
  });

const fixtureSymlinkError = (name: string, path: string): GuideFixtureSymlinkError =>
  new GuideFixtureSymlinkError({
    message: `Fixture "${name}" contains a symbolic link: ${path}`,
    fixtureName: name,
    path,
  });

const fixtureNotFoundError = (name: string, candidates: ReadonlyArray<string>): GuideFixtureNotFoundError =>
  new GuideFixtureNotFoundError({
    message: `Fixture "${name}" was not found in any candidate path`,
    fixtureName: name,
    candidates: [...candidates],
  });

const fixtureIoError = (path: string, message: string): FileIoError =>
  new FileIoError({
    message,
    path,
    remediation: `Ensure \`${path}\` exists and is readable/writable by this user, then re-run the command.`,
  });

const stable = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stable);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, stable(child)]),
  );
};

const persistTranscript = Effect.fnUntraced(function* (
  context: ScenarioContext,
  startedAt: string,
  exit: Exit.Exit<unknown, unknown>,
  repositoryRoot: string,
): Effect.fn.Return<void, import("effect").Cause.UnknownError> {
  const finished = yield* DateTime.now;
  const finishedAt = DateTime.formatIso(finished);
  return yield* Effect.tryPromise(async () => {
    const transcript = Schema.encodeSync(Transcript)({
      guideId: context.guideId,
      scenarioId: context.scenarioId,
      render: context.render,
      startedAt,
      finishedAt,
      durationMs: Math.max(
        0,
        DateTime.toEpochMillis(finished) - DateTime.toEpochMillis(DateTime.makeUnsafe(startedAt)),
      ),
      exitStatus: Exit.isSuccess(exit) ? "pass" : "fail",
      frames: context.transcript.frames,
    });
    const sanitized = sanitizeTranscriptValue(transcript, context.testDir);
    const variant = encodeVariantString(
      Object.entries(context.variant).map(([axis, value]) =>
        encodeVariantPair(encodeURIComponent(axis), encodeURIComponent(value)),
      ),
    );
    const output = join(
      repositoryRoot,
      "dist",
      "transcripts",
      "guides",
      context.guideId,
      `${context.scenarioId}${variantFileSuffix(variant)}.json`,
    );
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, `${JSON.stringify(stable(sanitized), null, 2)}\n`);
  });
}, Effect.orDie);

const readBytes = Effect.fnUntraced(function* (
  path: string,
): Effect.fn.Return<Uint8Array, FileSystemError, FileSystem> {
  const fileSystem = yield* FileSystem;
  const chunks = yield* Stream.runCollect(fileSystem.read(path));
  const arrays = chunks;
  const total = arrays.reduce((size, chunk) => size + chunk.byteLength, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of arrays) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
});

const copyFixtureDirectory = Effect.fnUntraced(function* (
  name: string,
  source: string,
  target: string,
  isRoot = true,
): Effect.fn.Return<void, GuideFixtureSymlinkError | FileSystemError, FileSystem> {
  const fileSystem = yield* FileSystem;
  const sourceStat = yield* fileSystem.lstat(source);
  if (sourceStat.isSymbolicLink === true) {
    return yield* Effect.fail(fixtureSymlinkError(name, source));
  }
  if (!sourceStat.isDirectory) {
    return yield* Effect.fail(
      fixtureIoError(source, `Fixture "${name}" source is not a directory: ${source}`),
    );
  }

  yield* fileSystem.mkdir(target);
  const entries = yield* fileSystem.readDir(source);
  for (const entry of entries) {
    if (isRoot && entry === RECIPE_FIXTURE_FILE_NAME) continue;
    const childSource = join(source, entry);
    const childTarget = join(target, entry);
    const childStat = yield* fileSystem.lstat(childSource);
    if (childStat.isSymbolicLink === true) {
      return yield* Effect.fail(fixtureSymlinkError(name, childSource));
    }
    if (childStat.isDirectory) {
      yield* copyFixtureDirectory(name, childSource, childTarget, false);
      continue;
    }
    if (childStat.isFile) {
      yield* fileSystem.write(childTarget, yield* readBytes(childSource));
    }
  }
});

const findFixtureSource = Effect.fnUntraced(function* (
  name: string,
  candidates: ReadonlyArray<string>,
): Effect.fn.Return<
  string,
  GuideFixtureNotFoundError | GuideFixtureSymlinkError | FileSystemError,
  FileSystem
> {
  const fileSystem = yield* FileSystem;
  for (const candidate of candidates) {
    const stat = yield* Effect.result(fileSystem.lstat(candidate));
    if (stat._tag === "Failure") {
      if (stat.failure instanceof FileNotFoundError) {
        continue;
      }
      return yield* Effect.fail(stat.failure);
    }
    if (stat.success.isSymbolicLink === true) {
      return yield* Effect.fail(fixtureSymlinkError(name, candidate));
    }
    if (stat.success.isDirectory) {
      return candidate;
    }
    return yield* Effect.fail(
      fixtureIoError(candidate, `Fixture "${name}" source is not a directory: ${candidate}`),
    );
  }
  return yield* Effect.fail(fixtureNotFoundError(name, candidates));
});

const createFixtureUse = (
  guideId: string,
  testDir: string,
  setWorkingDirectory: (path: string) => void,
  appendFrame: (frame: ScenarioTranscriptFrame) => void,
  repositoryRoot: string,
): ScenarioFixtures["use"] => {
  const copied = new Set<string>();

  return (name) => {
    const target = join(testDir, name);
    if (copied.has(name)) {
      return Effect.sync(() => {
        setWorkingDirectory(target);
        return target;
      });
    }

    const candidates = [
      join(repositoryRoot, "docs", "guides", guideId, "fixtures", name),
      join(repositoryRoot, "docs", "guides", "fixtures", name),
    ];
    return findFixtureSource(name, candidates).pipe(
      Effect.flatMap((source) => copyFixtureDirectory(name, source, target)),
      Effect.as(target),
      Effect.tap(() =>
        Effect.sync(() => {
          copied.add(name);
          setWorkingDirectory(target);
          appendFrame({ kind: "fixture", name, copiedTo: target });
        }),
      ),
      Effect.provide(BunFileSystem.layer),
    );
  };
};

const safeJsonParse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

// `<Inspect>` captures read-only state into the transcript and must never change
// pass/fail, so a missing file is recorded as `null` rather than raising.
const createInspect = (
  testDir: string,
  events: LandoEvent[],
  transcriptFrames: ScenarioTranscriptFrame[],
  appendFrame: (frame: ScenarioTranscriptFrame) => void,
): ScenarioContext["inspect"] =>
  Effect.fn("ScenarioContext.inspect")(function* (props) {
    if (props.file !== undefined || props.json !== undefined) {
      const target = props.file !== undefined ? "file" : "json";
      const relativePath = (props.file ?? props.json) as string;
      const file = Bun.file(join(testDir, relativePath));
      const exists = yield* Effect.promise(() => file.exists());
      const text = exists ? yield* Effect.promise(() => file.text()) : undefined;
      const value = text === undefined ? null : target === "json" ? safeJsonParse(text) : text;
      yield* Effect.sync(() => appendFrame({ kind: "inspect", target, value }));
      return;
    }
    if (props.events === true) {
      const value = [...events];
      yield* Effect.sync(() => appendFrame({ kind: "inspect", target: "events", value }));
      return;
    }
    const lastRun = transcriptFrames.findLast((frame) => frame.kind === "run");
    const value = lastRun !== undefined && lastRun.kind === "run" ? lastRun.stdout : "";
    yield* Effect.sync(() => appendFrame({ kind: "inspect", target: "output", value }));
  });

const appendInitAnswers = (
  args: ReadonlyArray<string>,
  answers: Readonly<Record<string, string>> | undefined,
): ReadonlyArray<string> => {
  if (answers === undefined || Object.keys(answers).length === 0) return args;
  if (args[0] !== "init" && args[0] !== "apps:init") return args;
  return [...args, ...Object.entries(answers).map(([name, value]) => `--answer=${name}=${value}`)];
};

type ArgvRunner = (
  args: ReadonlyArray<string>,
  cwd: string,
  options?: ScenarioRunOptions,
) => Effect.Effect<ScenarioRunResult, unknown>;

const initFlagDefinitions = formatFlagDefsForCommand(initSpec);
const initFlagsByToken = flagDefinitionsByToken(initFlagDefinitions);

/**
 * The destination argument and `--name` of an `init` argv, read with init's
 * own flag spec after the CLI's token split removes Lando's flags. This stays
 * off the command registry so `@lando/core/testing` does not load every plugin.
 */
const initTarget = (args: ReadonlyArray<string>): { destination?: string; name?: string } => {
  const { command } = splitCommandTokens(args, specOwnerPolicy(initSpec, initFlagDefinitions), "all");
  let destination: string | undefined;
  let name: string | undefined;
  for (let index = 0; index < command.argv.length; index += 1) {
    const token = command.argv[index];
    if (token === undefined) continue;
    if (token === "--") {
      destination ??= command.argv[index + 1];
      break;
    }
    if (!token.startsWith("-")) {
      destination ??= token;
      continue;
    }
    const [flag = token, inline] = token.split(/=(.*)/su, 2);
    const definition = initFlagsByToken.get(flag);
    if (definition === undefined || definition.boolean === true) continue;
    const value = inline ?? command.argv[index + 1];
    if (inline === undefined) index += 1;
    if (flag === "--name") name = value;
  }
  return { ...(destination === undefined ? {} : { destination }), ...(name === undefined ? {} : { name }) };
};

// `init` writes the app where `resolveInitDestination` points: its destination
// argument, else a `<name>` subdirectory. Advance the scenario cwd there so
// later commands find the generated `.lando.yml`. Shared by both runners.
const advanceWorkingDirectoryAfterInit = (
  args: ReadonlyArray<string>,
  options: ScenarioRunOptions | undefined,
  exitCode: number,
  cwd: string,
  setWorkingDirectory: (path: string) => void,
): void => {
  if ((args[0] !== "init" && args[0] !== "apps:init") || exitCode !== 0) return;
  const { destination, name: flagName } = initTarget(args.slice(1));
  const name = flagName ?? options?.answers?.name;
  if (destination === undefined && (name === undefined || name === "")) return;
  setWorkingDirectory(
    resolveInitDestination({
      cwd,
      ...(destination === undefined ? {} : { destination }),
      ...(name === undefined ? {} : { name }),
    }),
  );
};

// When a scenario `<Run answers>` drives `init`/`apps:init`, route the prompt
// answers through a seeded `TestInteractionService` so the executable-guide
// scenario answer flow is backed by the published test double, not only the
// `--answer=` argv path. Real CLI parsing/rendering is preserved: answers still
// flow as flags too, and any non-init command runs the dispatch unchanged.
const runInitDispatchWithSeededAnswers = (
  args: ReadonlyArray<string>,
  options: ScenarioRunOptions | undefined,
  runDispatch: () => Promise<void>,
): Promise<void> => {
  const answers = options?.answers;
  const isInit = args[0] === "init" || args[0] === "apps:init";
  if (!isInit || answers === undefined || Object.keys(answers).length === 0) return runDispatch();
  const interaction = makeTestInteractionService({ answers });
  return withInteractionServiceOverride(interaction.service, runDispatch);
};

const invokeRealCli = async (
  args: ReadonlyArray<string>,
  options: ScenarioRunOptions | undefined,
  events: LandoEvent[],
  provider: ReturnType<typeof makeScenarioProvider>,
  cwd: string,
  setWorkingDirectory: (path: string) => void,
  env: Readonly<Record<string, string | undefined>>,
  signal: AbortSignal,
  scenario: string,
  observeAuthoring?: (evidence: AuthoringEvidence) => void,
): Promise<ScenarioRunResult> => {
  // Scenario commands read an empty stdin, never the test runner's.
  const io = createBufferedRendererIO({ stdin: "" });
  let exitCode = 0;
  const runEvents: LandoEvent[] = [];
  const downloads = trackScenarioDownloads(signal, (origin) =>
    createStdioRendererIO().writeStderr(`[${scenario}] Waiting for download from ${origin}\n`),
  );
  const context = {
    cwd,
    env,
    io,
    setExitCode: (code: number) => {
      exitCode = code;
    },
    providerRegistry: provider.layer,
    serviceLayers: [provider.hostServices],
    ...(observeAuthoring === undefined ? {} : { observeAuthoring }),
    observeEvent: (event: LandoEvent) => {
      downloads.observe(event);
      runEvents.push(event);
      events.push(event);
    },
  };

  try {
    const cli = await import("../cli/index");
    const runDispatch = () =>
      cli.runCli({
        argv: args,
        rootUrl: new URL("../../bin/lando.ts", import.meta.url).href,
        context,
        signal,
      });
    await runInitDispatchWithSeededAnswers(args, options, runDispatch);
  } finally {
    downloads.dispose();
  }
  const stdoutText = io.stdout();
  const stderrText = io.stderr();
  if (!signal.aborted) advanceWorkingDirectoryAfterInit(args, options, exitCode, cwd, setWorkingDirectory);

  const result = {
    command: args,
    stdout: stdoutText,
    stderr: stderrText,
    exitCode,
    events: runEvents,
  } satisfies Omit<ScenarioRunResult, "_tag">;
  const errorTag = errorTagFromStderr(stderrText);
  return errorTag === undefined ? result : { ...result, _tag: errorTag };
};

// Wait for cancellation to settle before the scenario can start tearing down the app.
const runInterruptibleCli = (run: (signal: AbortSignal) => Promise<ScenarioRunResult>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const controller = new AbortController();
      return { controller, pending: Effect.runPromiseExit(Effect.tryPromise(() => run(controller.signal))) };
    }),
    ({ pending }) =>
      Effect.flatMap(
        Effect.promise(() => pending),
        (exit) => exit,
      ),
    ({ controller, pending }) =>
      Effect.promise(() => {
        controller.abort();
        return pending;
      }),
  );

// Windows matches environment names without case, so an override replaces every spelling it inherits.
const withRunEnv = (
  base: Readonly<Record<string, string | undefined>>,
  overrides: Readonly<Record<string, string | undefined>> | undefined,
): Readonly<Record<string, string | undefined>> => {
  if (overrides === undefined) return base;
  const replaced = new Set(Object.keys(overrides).map((key) => key.toUpperCase()));
  return {
    ...Object.fromEntries(Object.entries(base).filter(([key]) => !replaced.has(key.toUpperCase()))),
    ...overrides,
  };
};

const createScenarioRunCli = (
  events: LandoEvent[],
  setWorkingDirectory: (path: string) => void,
  env: Readonly<Record<string, string | undefined>>,
  faults: ScenarioProps["faults"],
  scenario: string,
  observeAuthoring?: (evidence: AuthoringEvidence) => void,
  projectUserMapping?: ScenarioProps["projectUserMapping"],
): ArgvRunner => {
  const provider = makeScenarioProvider(faults, projectUserMapping);
  return (command, cwd, options) =>
    runInterruptibleCli((signal) => {
      const args = appendInitAnswers(command, options?.answers);
      return invokeRealCli(
        args,
        options,
        events,
        provider,
        cwd,
        setWorkingDirectory,
        withRunEnv(env, options?.env),
        signal,
        scenario,
        observeAuthoring,
      );
    });
};

// This is an executable path, not a module for Knip to follow.
const compiledBinaryPath = (env: Readonly<Record<string, string | undefined>>): string =>
  resolve(env.LANDO_SCENARIO_E2E_BINARY ?? join(dirname(fileURLToPath(import.meta.url)), "../../dist/lando"));

const compiledLauncher = async (env: Readonly<Record<string, string | undefined>>) => {
  const binary = compiledBinaryPath(env);
  return { binary, exists: await Bun.file(binary).exists() };
};

const createE2eRunCli =
  (
    setWorkingDirectory: (path: string) => void,
    env: Readonly<Record<string, string | undefined>>,
  ): ArgvRunner =>
  (command, cwd, options) =>
    runInterruptibleCli(async (signal) => {
      const args = appendInitAnswers(command, options?.answers);
      const runEnv = withRunEnv(env, options?.env);
      const { binary, exists } = await compiledLauncher(env);
      if (!exists) {
        return {
          command: args,
          stdout: "",
          stderr: `compiled lando binary not found: ${binary}\n`,
          exitCode: 127,
          events: [],
        } satisfies ScenarioRunResult;
      }

      const proc = Bun.spawn({
        ...scenarioChild([binary, ...args], { cwd, env: runEnv, mode: "compiled" }),
        signal,
        ...(options?.timeoutMs === undefined ? {} : { timeout: options.timeoutMs, killSignal: "SIGKILL" }),
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      advanceWorkingDirectoryAfterInit(args, options, exitCode, cwd, setWorkingDirectory);

      const result = {
        command: args,
        stdout,
        stderr,
        exitCode,
        ...(proc.signalCode === null ? {} : { signal: proc.signalCode }),
        events: [],
      } satisfies Omit<ScenarioRunResult, "_tag">;
      const errorTag = errorTagFromStderr(stderr);
      return errorTag === undefined ? result : { ...result, _tag: errorTag };
    });

const selectRunner = (
  runnerKind: ScenarioRunnerKind,
  events: LandoEvent[],
  setWorkingDirectory: (path: string) => void,
  env: Readonly<Record<string, string | undefined>>,
  faults: ScenarioProps["faults"],
  scenario: string,
  observeAuthoring?: (evidence: AuthoringEvidence) => void,
  projectUserMapping?: ScenarioProps["projectUserMapping"],
): ArgvRunner => {
  if (runnerKind === "e2e") return createE2eRunCli(setWorkingDirectory, env);
  return createScenarioRunCli(
    events,
    setWorkingDirectory,
    env,
    faults,
    scenario,
    observeAuthoring,
    projectUserMapping,
  );
};

const createRunCli = (
  events: LandoEvent[],
  appendFrame: (frame: ScenarioTranscriptFrame) => void,
  testDir: string,
  getWorkingDirectory: () => string,
  setWorkingDirectory: (path: string) => void,
  runnerKind: ScenarioRunnerKind,
  env: Readonly<Record<string, string | undefined>>,
  options: Pick<
    WithScenarioContextOptions,
    "runCli" | "faults" | "guideId" | "scenarioId" | "projectUserMapping"
  >,
): ScenarioContext["runCli"] => {
  const { runCli: override, faults, projectUserMapping } = options;

  // Use only static case names and a call ordinal; argv, paths and output may contain secrets.
  const authoringCase =
    options.guideId === "authoring-new-plugin" && options.scenarioId === "scaffold-bare"
      ? "scaffold-bare"
      : options.guideId === "template-plugin" && options.scenarioId === "preview-standalone-plugin"
        ? "preview-standalone-plugin"
        : options.guideId === "template-plugin" && options.scenarioId === "create-plugin"
          ? "create-plugin"
          : undefined;
  const traceIO =
    authoringCase !== undefined && process.env.LANDO_TEST_AUTHORING_STEPS === "1"
      ? createStdioRendererIO()
      : undefined;
  let step = 0;
  const observeAuthoring =
    traceIO === undefined
      ? undefined
      : (record: AuthoringEvidence) => {
          const detail =
            record.kind === "start"
              ? "start"
              : record.kind === "elapsed"
                ? `elapsedMs=${record.elapsedMs}`
                : `payload=${record.payload} packageCount=${record.count}`;
          traceIO.writeStderr(
            `authoring-phase case=${authoringCase} step=${step} phase=${record.phase} ${detail}\n`,
          );
        };
  const runner: ArgvRunner =
    override === undefined
      ? selectRunner(
          runnerKind,
          events,
          setWorkingDirectory,
          env,
          faults,
          `${options.guideId}:${options.scenarioId}`,
          observeAuthoring,
          projectUserMapping,
        )
      : (args, _cwd, options) => Effect.tryPromise(() => override(args, options));

  return Effect.fn("ScenarioContext.runCli")(function* (command, options) {
    const started = yield* Clock.currentTimeMillis;
    const args = yield* parseCommand(command);
    const stepNumber = traceIO === undefined ? 0 : ++step;
    if (traceIO !== undefined) {
      yield* Effect.sync(() => {
        traceIO.writeStderr(`authoring-step case=${authoringCase} step=${stepNumber} start\n`);
      });
    }
    const cwd = options?.cwd ?? getWorkingDirectory();
    const result = yield* runner(args, cwd, resolveWorkspaceEnv(testDir, options));
    const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - started);
    yield* Effect.sync(() => {
      if (traceIO !== undefined) {
        traceIO.writeStderr(
          `authoring-step case=${authoringCase} step=${stepNumber} elapsedMs=${durationMs}\n`,
        );
      }
      appendFrame({
        kind: "run",
        command: result.command,
        stdout: result.stdout,
        stderr: result.stderr,
        exit: result.exitCode,
        durationMs,
        ...(result.events.length === 0 ? {} : { events: [...result.events] }),
      });
      const enter = options?.enter;
      if (result.exitCode === 0 && enter !== undefined) {
        const target = resolve(cwd, enter);
        if (isAbsolute(enter) || !isPathWithin(testDir, target)) {
          throw new Error("Guide Run enter requires a relative path inside the scenario workspace.");
        }
        const directory = realpathSync(target);
        if (!isPathWithin(testDir, directory) || !statSync(directory).isDirectory()) {
          throw new Error("Guide Run enter requires a directory inside the scenario workspace.");
        }
        setWorkingDirectory(directory);
      }
    });
    return result;
  });
};

const resolveWorkspaceEnv = (
  testDir: string,
  options: ScenarioRunOptions | undefined,
): ScenarioRunOptions | undefined =>
  options?.env === undefined
    ? options
    : {
        ...options,
        env: Object.fromEntries(
          Object.entries(options.env).map(([key, value]) => [
            key,
            value?.startsWith("./") || value?.startsWith("../") ? resolve(testDir, value) : value,
          ]),
        ),
      };

type E2eScenarioContext = ScenarioContext & {
  readonly fetch: (
    props: Pick<FetchProps, "url" | "headers" | "method">,
  ) => ReturnType<typeof requestScenarioRoute>;
};
type InternalScenarioContext = ScenarioContext & Partial<Pick<E2eScenarioContext, "fetch">>;

const makeScenarioContext = (
  options: WithScenarioContextOptions,
  testDir: string,
  runnerKind: ScenarioRunnerKind,
): InternalScenarioContext => {
  const runtime = options.runtime ?? makeTestRuntime({ bootstrap: "provider" });
  const events: LandoEvent[] = [];
  const transcriptFrames: ScenarioTranscriptFrame[] = [];
  let hiddenDepth = 0;
  const appendFrame = (frame: ScenarioTranscriptFrame): void => {
    if (hiddenDepth > 0) return;
    transcriptFrames.push(frame);
  };
  const hidden = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        hiddenDepth += 1;
      }),
      () => effect,
      () =>
        Effect.sync(() => {
          hiddenDepth = Math.max(0, hiddenDepth - 1);
        }),
    );
  let workingDirectory = testDir;
  const getWorkingDirectory = () => workingDirectory;
  // A scenario never leaves its own workspace, whatever path a command names.
  const setWorkingDirectory = (path: string) => {
    if (!isPathWithin(testDir, path)) {
      throw new Error(`Scenario working directory ${path} is outside the scenario workspace ${testDir}.`);
    }
    workingDirectory = path;
  };

  const deferCleanup: ScenarioContext["deferCleanup"] = Effect.fnUntraced(function* <R>(
    actions: ReadonlyArray<Effect.Effect<unknown, unknown, R>>,
    isHidden: boolean,
  ) {
    let checkpoint: { readonly cwd: string; readonly frameIndex: number } | undefined;
    const cleanup = Effect.gen(function* () {
      let failure: Cause.Cause<unknown> | undefined;
      const previousCwd = workingDirectory;
      const end = transcriptFrames.length;
      workingDirectory = checkpoint?.cwd ?? previousCwd;
      try {
        for (const action of actions) {
          const exit = yield* Effect.exit(action);
          if (Exit.isFailure(exit)) {
            failure =
              failure === undefined
                ? annotateFailureRole(exit.cause, "cleanup")
                : mergeFailure(failure, exit.cause, "cleanup");
          }
        }
      } finally {
        workingDirectory = previousCwd;
        // Scope closes these in reverse order, so earlier frame indexes remain valid.
        if (checkpoint !== undefined) {
          const frames = transcriptFrames.splice(end);
          transcriptFrames.splice(checkpoint.frameIndex, 0, ...frames);
        }
        appendFrame({ kind: "cleanup", command: [], exit: failure === undefined ? 0 : 1 });
      }
      if (failure !== undefined) return yield* Effect.failCause(failureDefectCause(failure));
    });
    yield* Effect.addFinalizer(() => (isHidden ? hidden(cleanup) : cleanup));
    return () => {
      checkpoint = { cwd: workingDirectory, frameIndex: transcriptFrames.length };
    };
  });

  const gitEnv = {
    GIT_CONFIG_GLOBAL: join(testDir, "host", "gitconfig"),
    XDG_CONFIG_HOME: join(testDir, "host", "xdg"),
  };
  const env =
    runnerKind === "e2e"
      ? withRunEnv(options.e2eEnv ?? process.env, gitEnv)
      : {
          ...process.env,
          ...gitEnv,
          LANDO_USER_DATA_ROOT: join(testDir, "host", "data"),
          LANDO_USER_CACHE_ROOT: join(testDir, "host", "cache"),
          LANDO_USER_CONF_ROOT: join(testDir, "host", "config"),
          LANDO_SYSTEM_PLUGIN_ROOT: join(testDir, "host", "system-plugins"),
        };
  const runCli = createRunCli(
    events,
    appendFrame,
    testDir,
    getWorkingDirectory,
    setWorkingDirectory,
    runnerKind,
    env,
    options,
  );
  const context = ScenarioContext.of({
    guideId: options.guideId,
    scenarioId: options.scenarioId,
    layer: runnerKind === "e2e" ? "e2e" : "scenario",
    render: options.render ?? true,
    variant: options.variant ?? {},
    testDir,
    runtime,
    vars: new Map(options.vars ?? []),
    capture: makeScenarioCapture(),
    runCli,
    startCli: Effect.fn("ScenarioContext.startCli")(function* (command, startOptions) {
      const args = yield* parseCommand(command);
      let launcher: readonly string[];
      if (runnerKind === "e2e") {
        const { binary, exists } = yield* Effect.promise(() => compiledLauncher(env));
        if (!exists) {
          return yield* new ScenarioProcessError({
            reason: "missing-binary",
            message: `Compiled Lando binary not found: ${binary}`,
            remediation: "Build Lando or select a compiled binary in LANDO_SCENARIO_E2E_BINARY.",
            stderr: "",
          });
        }
        launcher = [binary];
      } else {
        launcher = [
          process.execPath,
          "--no-env-file",
          fileURLToPath(new URL("../../bin/lando.ts", import.meta.url)),
        ];
      }
      const { env: startEnv, ...processOptions } = startOptions ?? {};
      return yield* startScenarioProcess(
        scenarioChild([...launcher, ...args], {
          cwd: getWorkingDirectory(),
          env,
          ...(startEnv === undefined ? {} : { envOverrides: startEnv }),
          mode: runnerKind === "e2e" ? "compiled" : "host-only",
        }),
        {
          command: args,
          ...processOptions,
          ...(hiddenDepth === 0
            ? { record: (frame: ScenarioTranscriptFrame) => transcriptFrames.push(frame) }
            : {}),
        },
      );
    }),
    shell: (command) => Effect.fail(shellNotImplemented(command)),
    inspect: createInspect(testDir, events, transcriptFrames, appendFrame),
    hidden,
    deferCleanup,
    events,
    transcript: {
      frames: transcriptFrames,
      append: (frame) => Effect.sync(() => appendFrame(frame)),
    },
    fixtures: {
      use: createFixtureUse(
        options.guideId,
        testDir,
        setWorkingDirectory,
        appendFrame,
        options.repositoryRoot ?? repoRoot,
      ),
    },
  });
  if (runnerKind !== "e2e") return context;
  return {
    ...context,
    fetch: Effect.fnUntraced(function* (props: Pick<FetchProps, "url" | "headers" | "method">) {
      const info = hidden(context.runCli(["info", "--format=json"])).pipe(
        mapFailures(
          () =>
            new ScenarioFetchError({
              message: "Fetch could not run lando info to resolve the route.",
              remediation: "Check that the guide can run `lando info --format=json` in the fixture.",
            }),
        ),
        Effect.flatMap((run) =>
          run.exitCode === 0
            ? Effect.succeed(run.stdout)
            : Effect.fail(
                new ScenarioFetchError({
                  message: `Fetch could not resolve the route: lando info exited with status ${run.exitCode}.`,
                  remediation: "Run `lando info --format=json` in the fixture and resolve its error first.",
                }),
              ),
        ),
      );
      const url = yield* resolveFetchUrl(props.url, info);
      const ca = url.protocol === "https:" ? yield* readScenarioCa(getWorkingDirectory(), env) : undefined;
      return yield* requestScenarioRoute(url, props, ca);
    }),
  } satisfies E2eScenarioContext;
};

// Drupal can leave sites/default read-only, blocking recursive removal.
const removeScenarioDir = (dir: string) =>
  rm(dir, { recursive: true, force: true }).catch(async () => {
    await chmodTreeUserWritable(dir);
    await rm(dir, { recursive: true, force: true });
  });

// Cleanup removes the app's containers, so a failed scenario records their logs in its transcript first.
const recordServiceLogs = (context: ScenarioContext) =>
  Effect.exit(context.runCli(["logs", "--tail=500"], { timeoutMs: SERVICE_LOGS_TIMEOUT_MS }));

const withScenarioContextInternal = <A, E, R, WorkspaceError = never>(
  options: WithScenarioContextOptions,
  runner: {
    readonly kind: ScenarioRunnerKind;
    readonly checkWorkspace?: (root: string) => Effect.Effect<void, WorkspaceError>;
  },
  body: (context: InternalScenarioContext) => Effect.Effect<A, E, R>,
): Effect.Effect<
  A,
  E | Cause.UnknownError | WorkspaceError,
  Exclude<Exclude<R, ScenarioContext>, Scope.Scope>
> =>
  Effect.scoped(
    Effect.acquireRelease(
      Effect.tryPromise(() =>
        realpath(tmpdir()).then((root) =>
          mkdtemp(join(root, `lando-scenario-${options.guideId}-${options.scenarioId}-`)),
        ),
      ),
      (testDir, exit) => {
        if (process.env.KEEP_SCENARIO_DIRS !== "1") {
          return Effect.promise(() =>
            removeScenarioDir(testDir).catch((error: unknown) => {
              const ownershipFailed =
                Exit.isFailure(exit) &&
                exit.cause.reasons.some(
                  (reason) => Cause.isFailReason(reason) && reason.error instanceof ScenarioOwnershipError,
                );
              // The ownership diagnostic already explains why the workspace could not be removed.
              if (!ownershipFailed || !isPermissionDenied(error)) throw error;
            }),
          );
        }
        return process.env.LANDO_DOCS_SCENARIO_KEEP === "1"
          ? Console.log(`Scenario temp dir: ${testDir}`)
          : Effect.void;
      },
    ).pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* (testDir) {
          const context = makeScenarioContext(options, testDir, runner.kind);
          const startedAt = DateTime.formatIso(yield* DateTime.now);
          // Inner Effect.scoped is load-bearing: it closes the body's scope
          // (running `addFinalizer` callbacks that push cleanup frames) before
          // the ownership check and transcript persistence.
          return yield* Effect.scoped(
            body(context).pipe(
              Effect.provideService(ScenarioContext, context),
              Effect.onExit((exit) =>
                runner.kind === "e2e" && Exit.isFailure(exit) ? recordServiceLogs(context) : Effect.void,
              ),
            ),
          ).pipe(
            Effect.onExit(() => runner.checkWorkspace?.(testDir) ?? Effect.void),
            Effect.onExit((exit) =>
              persistTranscript(context, startedAt, exit, options.repositoryRoot ?? repoRoot),
            ),
          );
        }),
      ),
    ),
  );

/**
 * Runs a scenario body with a temporary context that dispatches the real CLI in process against
 * the scenario's own in-memory provider.
 * The temp directory is cleaned up unless scenario preservation environment variables are set, and a transcript is persisted after the body exits.
 * @param options Context creation options for the guide scenario.
 * @param body Effectful scenario body that receives the created context.
 * @returns The body effect with the scenario context service provided.
 */
export const withScenarioContext = <A, E, R>(
  options: WithScenarioContextOptions,
  body: (context: ScenarioContext) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | Cause.UnknownError, Exclude<Exclude<R, ScenarioContext>, Scope.Scope>> =>
  withScenarioContextInternal(options, { kind: "testOnlyFake" }, body);

/**
 * Factory for running scenario bodies against each supported runner.
 * All methods create a temp scenario context, provide the `ScenarioContext` service, and persist a transcript on exit.
 */
export const ScenarioContextFactory = {
  /**
   * Runs with the source in-process scenario runner.
   * @param options Context creation options for the guide scenario.
   * @param body Effectful scenario body that receives the created context.
   * @returns The body effect with source-mode scenario CLI behavior.
   */
  scenario: <A, E, R>(
    options: WithScenarioContextOptions,
    body: (context: ScenarioContext) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | Cause.UnknownError, Exclude<Exclude<R, ScenarioContext>, Scope.Scope>> =>
    withScenarioContextInternal(options, { kind: "scenario" }, body),
  /**
   * Runs with the compiled binary e2e runner.
   * @param options Context creation options for the guide scenario.
   * @param body Effectful scenario body that receives the created context.
   * @returns The body effect with compiled-binary CLI behavior.
   */
  e2e: <A, E, R>(
    options: WithScenarioContextOptions,
    body: (context: E2eScenarioContext) => Effect.Effect<A, E, R>,
  ): Effect.Effect<
    A,
    E | Cause.UnknownError | ScenarioOwnershipError,
    Exclude<Exclude<R, ScenarioContext>, Scope.Scope>
  > =>
    withScenarioContextInternal(
      options,
      { kind: "e2e", checkWorkspace: checkScenarioOwnership },
      ({ fetch, ...context }) => {
        if (fetch === undefined) throw new Error("The e2e runner must supply Fetch.");
        return body({ ...context, fetch });
      },
    ),
  /**
   * Runs the real CLI in process against the scenario's in-memory provider, as generated guides do.
   * @param options Context creation options for the guide scenario.
   * @param body Effectful scenario body that receives the created context.
   * @returns The body effect with fake scenario CLI behavior.
   */
  testOnlyFake: <A, E, R>(
    options: WithScenarioContextOptions,
    body: (context: ScenarioContext) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | Cause.UnknownError, Exclude<Exclude<R, ScenarioContext>, Scope.Scope>> =>
    withScenarioContextInternal(options, { kind: "testOnlyFake" }, body),
} as const;
