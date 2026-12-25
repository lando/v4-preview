/**
 * Default `layer` — the single prompting chokepoint.
 *
 * Wraps the existing line-based prompt engine (`collectPrompts`) behind the
 * published `InteractionService` Effect interface. `PromptIO` is an internal
 * Live-layer detail here, not the public prompting surface.
 *
 * A batch that reads the terminal first takes it from the command's live progress
 * (`suspendCommandProgress`): a drawn task tree holds stdin in raw mode, so a
 * line-mode answer would never arrive and Ctrl-C would not reach the prompt.
 *
 * Renderer-boundary carve-out: this module owns the Live-layer stdin reader
 * and the no-renderer fallback writer. Prompt questions use the renderer
 * host's acknowledged stderr write when available; other diagnostics use
 * `Renderer.output.stderr`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  RedactionService,
  createPayloadValues,
  createStandaloneRedactor,
  redactKnownValues,
} from "@lando/redaction/service";
import { wrapIndentedToWidth } from "@lando/renderer/console-layout";
import { RendererHost, writePromptToHost } from "@lando/renderer/io";
import {
  InteractionCancelledError,
  InteractionRequiredError,
  InteractionUnavailableError,
  PromptValidationError,
  RecipeMissingAnswerError,
  RecipePromptValidationError,
  causeMessage,
} from "@lando/sdk/errors";
import type {
  PromptBatchOptions,
  PromptChoice,
  PromptMode,
  PromptSpec,
  RecipePrompt,
  PromptAnswer as SdkPromptAnswer,
} from "@lando/sdk/schema";
import {
  type ConfirmSpec,
  type InteractionError,
  InteractionService,
  type InteractionServiceShape,
  Logger,
  type PromptAnswers,
  Renderer,
  type SecretSpec,
  type SelectSpec,
} from "@lando/sdk/services";
import { Cause, Context, Effect, Layer, Option, Redacted, Semaphore } from "effect";

import { suspendCommandProgress } from "../cli/command-progress.ts";
import { withPromptOutput } from "../cli/run-output";
import type { PromptDriverRequest } from "../recipes/prompts/driver";
import {
  type CollectPromptsOptions,
  type EditorRunner,
  type PromptAnswers as EnginePromptAnswers,
  PromptCancelledError,
  type PromptDriver,
  type PromptIO,
  type PromptLineReader,
  collectPrompts,
  createDefaultEditorRunner,
  createLineReader,
  createStdioPromptIO,
} from "../recipes/prompts/index";
import { CliInvocation } from "../runtime/invocation-context";
import { type InteractiveDriverGate, resolveInteractivePromptDriver } from "./interactive-driver";
import { getInteractionServiceOverride } from "./testing-override";

const STDIO_INTERACTION_ID = "stdio";

type RendererService = Context.Service.Shape<typeof Renderer>;

/** A choice without a label shows its value, so a value that needs masking gets a masked label. */
const redactChoice = (choice: PromptChoice, redact: (text: string) => string): PromptChoice => {
  const shown = typeof choice === "object" ? (choice.label ?? String(choice.value)) : String(choice);
  const label = redact(shown);
  if (typeof choice !== "object") return label === shown ? choice : { value: choice, label };
  return {
    ...choice,
    ...(choice.label === undefined && label === shown ? {} : { label }),
    ...(choice.description === undefined ? {} : { description: redact(choice.description) }),
  };
};

const redactChoices = (
  choices: ReadonlyArray<PromptChoice>,
  redact: (text: string) => string,
): ReadonlyArray<PromptChoice> => choices.map((choice) => redactChoice(choice, redact));

const redactPromptText = (
  request: PromptDriverRequest,
  redact: (text: string) => string,
): PromptDriverRequest => ({
  ...request,
  prompt: {
    ...request.prompt,
    message: redact(request.prompt.message),
    ...(request.prompt.choices === undefined
      ? {}
      : { choices: redactChoices(request.prompt.choices, redact) }),
  },
  ...(request.choices === undefined ? {} : { choices: redactChoices(request.choices, redact) }),
  ...(request.issue === undefined ? {} : { issue: redact(request.issue) }),
  ...(request.help === undefined ? {} : { help: redact(request.help) }),
  ...(request.footer === undefined
    ? {}
    : {
        footer: request.footer.map((line) => ({
          ...line,
          render: (raw: string) => redact(line.render(raw)),
        })),
      }),
  ...(request.step === undefined
    ? {}
    : {
        step: {
          ...request.step,
          ...(request.step.header === undefined ? {} : { header: redact(request.step.header) }),
          summary: request.step.summary.map((item) => ({
            ...item,
            label: redact(item.label),
            value: redact(item.value),
          })),
        },
      }),
});

/** A confirm control reads its seed only as yes or no and never displays it. */
const seedNeverShown = (request: PromptDriverRequest): boolean =>
  request.mode === "confirm" || (request.mode === "normal" && request.prompt.type === "confirm");

/**
 * Text controls prefill the previous answer or the default and show the default as
 * a placeholder, so each seed that needs masking is withheld rather than shown or
 * submitted as the sentinel; a safe one is kept. The runtime still applies the real
 * default to an empty answer, and choice controls preselect from `selected`, not seed text.
 */
const withholdMaskedSeeds = (
  request: PromptDriverRequest,
  redact: (text: string) => string,
): PromptDriverRequest => {
  const needsMasking = (seed: string | undefined): boolean => seed !== undefined && redact(seed) !== seed;
  const { defaultRaw, initialRaw, ...unseeded } = request;
  const { default: promptDefault, ...prompt } = request.prompt;
  const withholdDefault =
    needsMasking(defaultRaw) || needsMasking(promptDefault === undefined ? undefined : String(promptDefault));
  return {
    ...unseeded,
    prompt: withholdDefault ? prompt : request.prompt,
    ...(withholdDefault || defaultRaw === undefined ? {} : { defaultRaw }),
    ...(initialRaw === undefined || needsMasking(initialRaw) ? {} : { initialRaw }),
  };
};

const redactPromptRequest = (
  request: PromptDriverRequest,
  redact: (text: string) => string,
): PromptDriverRequest =>
  redactPromptText(seedNeverShown(request) ? request : withholdMaskedSeeds(request, redact), redact);

interface PromptIoOptions {
  readonly renderer: Option.Option<RendererService>;
  readonly host: typeof RendererHost.Service;
  readonly signal: AbortSignal;
  readonly redact: (text: string) => string;
  readonly beforePaint: () => Promise<void>;
}

interface OpenBatch {
  readonly service: Semaphore.Semaphore;
  readonly parent: OpenBatch | undefined;
  open: boolean;
}

const CurrentBatch = Context.Reference<OpenBatch | undefined>("@lando/core/OpenPromptBatch", {
  defaultValue: () => undefined,
});
// Prompt callbacks can enter a new Effect runtime, outside the calling fiber's context.
const callbackBatch = new AsyncLocalStorage<OpenBatch | undefined>();

/** Driver-resolution seam: render rich (e.g. OpenTUI) controls when interactive on a TTY. */
export type ResolveInteractionDriver = (gate: {
  readonly isTTY: boolean;
  readonly yes: boolean;
  readonly nonInteractive: boolean;
  readonly debug?: InteractiveDriverGate["debug"];
}) => Promise<PromptDriver | undefined>;

/** Adapts the OpenTUI prompt-driver loader to the {@link ResolveInteractionDriver} seam; overrides are test-only. */
export const makeDefaultResolveInteractionDriver = (
  overrides: Pick<InteractiveDriverGate, "debug" | "env" | "importRendererPlugin"> = {},
): ResolveInteractionDriver => {
  return (gate) => {
    const debug = overrides.debug ?? gate.debug;
    return resolveInteractivePromptDriver({
      isTTY: gate.isTTY,
      yes: gate.yes,
      nonInteractive: gate.nonInteractive,
      ...(overrides.env === undefined ? {} : { env: overrides.env }),
      ...(overrides.importRendererPlugin === undefined
        ? {}
        : { importRendererPlugin: overrides.importRendererPlugin }),
      ...(debug === undefined ? {} : { debug }),
    });
  };
};

/** Construction inputs; all optional so tests can script stdin/stdout and inject a driver. */
export interface InteractionServiceDeps {
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: NodeJS.WritableStream;
  readonly stderr?: NodeJS.WritableStream;
  readonly resolveDriver?: ResolveInteractionDriver;
  /** Opens `editor` prompts; defaults to the user's `$VISUAL`/`$EDITOR`. */
  readonly editorRunner?: EditorRunner;
  readonly id?: string;
  readonly defaultMode?: PromptMode;
}

type InternalPromptBatchOptions = PromptBatchOptions & {
  readonly chrome?: CollectPromptsOptions["chrome"];
  readonly header?: CollectPromptsOptions["header"];
  readonly context?: CollectPromptsOptions["context"];
  /** Mark standalone confirmations as contextual so drivers that cannot paint inline decline them. */
  readonly contextualConfirm?: boolean;
  readonly phpComposerCompat?: CollectPromptsOptions["phpComposerCompat"];
  readonly reviewed?: ConfirmSpec["reviewed"];
};

const isTtyStdin = (stdin: NodeJS.ReadableStream): boolean =>
  (stdin as Partial<Pick<RawCapableTty, "isTTY">>).isTTY === true;

interface RawCapableTty {
  readonly isTTY?: boolean;
  readonly isRaw?: boolean;
  readonly setRawMode: (mode: boolean) => void;
}

const asRawTty = (stdin: NodeJS.ReadableStream): RawCapableTty | undefined => {
  const candidate = stdin as Partial<RawCapableTty>;
  return typeof candidate.setRawMode === "function" ? (stdin as unknown as RawCapableTty) : undefined;
};

const readRawMode = (stdin: NodeJS.ReadableStream): boolean | undefined => asRawTty(stdin)?.isRaw;

const restoreTty = (stdin: NodeJS.ReadableStream, rawModeBefore: boolean | undefined): void => {
  const tty = asRawTty(stdin);
  if (tty !== undefined && tty.isTTY === true && rawModeBefore !== undefined && tty.isRaw !== rawModeBefore) {
    tty.setRawMode(rawModeBefore);
  }
};

const isCancellation = (cause: unknown): boolean =>
  cause instanceof PromptCancelledError || (cause instanceof Error && cause.name === "PromptCancelledError");

const mapInteractionError = (cause: unknown, serviceId: string): InteractionError => {
  if (cause instanceof RecipeMissingAnswerError) {
    return new InteractionRequiredError({
      message: cause.message,
      promptName: cause.promptName,
      remediation: cause.remediation,
    });
  }
  if (cause instanceof RecipePromptValidationError) {
    return new PromptValidationError({
      message: cause.message,
      promptName: cause.promptName,
      promptType: cause.promptType,
      issue: cause.issue,
      remediation: cause.remediation,
    });
  }
  if (isCancellation(cause)) {
    return new InteractionCancelledError({
      message: cause instanceof Error ? cause.message : "Prompt cancelled.",
      remediation: "Provide answers via --answer/--answers/--yes, or re-run interactively.",
    });
  }
  return new InteractionUnavailableError({
    message: `Interaction failed: ${causeMessage(cause)}`,
    serviceId,
    remediation: "Provide answers non-interactively via --answer/--answers/--yes.",
  });
};

const interruptedCancellation = (): InteractionCancelledError =>
  new InteractionCancelledError({
    message: "Prompt interrupted.",
    remediation: "Re-run and provide answers via --answer/--answers/--yes, or run interactively.",
  });

const resolveGate = (
  options: PromptBatchOptions | undefined,
  isTty: boolean,
  defaultMode: PromptMode,
): { readonly yes: boolean; readonly nonInteractive: boolean; readonly interactive: boolean } => {
  const yes = options?.yes === true;
  let interactive: boolean;
  if (options?.interactive === true) interactive = true;
  else if (options?.interactive === false) interactive = false;
  else {
    const mode = options?.mode ?? defaultMode;
    interactive = mode === "interactive" ? true : mode === "non-interactive" ? false : isTty;
  }
  return { yes, nonInteractive: !interactive, interactive };
};

const readAnswersFileJson = async (path: string): Promise<Record<string, string>> => {
  const raw = JSON.parse(await readFile(path, "utf8")) as unknown;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`answers file "${path}" must contain a JSON object`);
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") throw new Error(`answer "${key}" in "${path}" must be a string`);
    out[key] = value;
  }
  return out;
};

export const makeInteractionService = (deps: InteractionServiceDeps = {}): InteractionServiceShape => {
  const stdin = deps.stdin ?? process.stdin;
  const stderr = deps.stderr ?? process.stderr;
  const isInteractiveTerminal = (): boolean =>
    isTtyStdin(stdin) && "isTTY" in stderr && stderr.isTTY === true;
  const id = deps.id ?? STDIO_INTERACTION_ID;
  const defaultMode: PromptMode = deps.defaultMode ?? "auto";
  // One reader per service instance; it hands unread input back to stdin after every read.
  const lineReader: PromptLineReader = createLineReader(stdin);
  // Serialize batches: every batch reads the one stdin stream.
  const promptLock = Semaphore.makeUnsafe(1);

  const buildIo = ({ renderer, host, signal, redact, beforePaint }: PromptIoOptions): PromptIO => {
    const base = createStdioPromptIO({
      stdin,
      lineReader,
      ...(deps.stderr === undefined ? {} : { stderr: deps.stderr }),
      signal,
    });
    const write = async (chunk: string): Promise<void> => {
      await beforePaint();
      if (signal.aborted) throw new PromptCancelledError("Prompt aborted.");
      const safe = redact(chunk);
      // Once submitted, even an uncooperative sink must settle before the batch releases the terminal.
      if (host !== undefined) await writePromptToHost(host.io, safe);
      else if (Option.isSome(renderer)) await Effect.runPromise(renderer.value.output.stderr(safe));
      else await base.write(safe);
    };
    return { ...base, write, writeError: write };
  };

  const runEngine = Effect.fnUntraced(function* (
    collect: Omit<CollectPromptsOptions, "io">,
    output: Pick<PromptIoOptions, "renderer" | "host"> & {
      readonly intervene: Effect.Effect<void>;
      readonly reviewed: boolean;
    },
  ) {
    const batch = yield* CurrentBatch;
    const redaction = yield* Effect.serviceOption(RedactionService);
    const scoped = { sourceEnv: (yield* CliInvocation).env };
    const redactor =
      redaction._tag === "Some"
        ? yield* redaction.value.forProfile("secrets", scoped)
        : createStandaloneRedactor("secrets", scoped);
    const values = output.reviewed ? createPayloadValues([], scoped) : undefined;
    const redact = (text: string): string =>
      values === undefined ? redactor.redactString(text) : redactKnownValues(values, text);
    const maskRequest = (request: PromptDriverRequest): PromptDriverRequest =>
      redactPromptRequest(request, redact);
    return yield* Effect.uninterruptibleMask((restore) =>
      restore(
        Effect.callback<EnginePromptAnswers, InteractionError>((resume, signal) => {
          let separation: Promise<void> | undefined;
          const beforePaint = async (): Promise<void> => {
            if (signal.aborted) throw new PromptCancelledError("Prompt aborted.");
            // Every paint joins the one barrier, which can itself paint a sentinel.
            separation ??= Effect.runPromise(output.intervene);
            await separation;
            if (signal.aborted) throw new PromptCancelledError("Prompt aborted.");
          };
          const editorRunner =
            deps.editorRunner ??
            createDefaultEditorRunner({ beforeSpawn: beforePaint, stdoutToStderr: true });
          // An editor buffer is the answer being edited: withhold a seed that needs masking instead of masking it.
          const maskedEditorRunner: EditorRunner = async (request) => {
            if (deps.editorRunner !== undefined) await beforePaint();
            const content = redact(request.content) === request.content ? request.content : "";
            return editorRunner({ ...request, content, signal });
          };
          const rawModeBefore = readRawMode(stdin);
          const io = buildIo({ ...output, signal, redact, beforePaint });
          const driver = collect.interactiveDriver;
          const openSession = driver?.openSession;
          const interactiveDriver: typeof driver =
            driver === undefined
              ? undefined
              : {
                  readRaw: async (request) => {
                    await beforePaint();
                    return driver.readRaw(maskRequest(request), signal);
                  },
                  ...(driver.declines === undefined ? {} : { declines: driver.declines }),
                  ...(driver.supportsOmission === true ? { supportsOmission: true } : {}),
                  ...(openSession === undefined
                    ? {}
                    : {
                        openSession: async () => {
                          await beforePaint();
                          const session = await openSession(signal);
                          return {
                            readRaw: async (request, readSignal) => {
                              await beforePaint();
                              return session.readRaw(maskRequest(request), readSignal);
                            },
                            close: () => session.close(),
                          };
                        },
                      }),
                };
          const collectPromise = callbackBatch.run(batch, () =>
            collectPrompts({
              ...collect,
              editorRunner: maskedEditorRunner,
              ...(interactiveDriver === undefined ? {} : { interactiveDriver }),
              io,
            }),
          );
          collectPromise.then(
            (answers) => resume(Effect.succeed(answers)),
            (cause) => resume(Effect.fail(mapInteractionError(cause, id))),
          );
          return Effect.promise(() =>
            collectPromise.then(
              () => undefined,
              () => undefined,
            ),
          ).pipe(Effect.ensuring(Effect.sync(() => restoreTty(stdin, rawModeBefore))));
        }),
      ).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.fail(interruptedCancellation()) : Effect.failCause(cause),
        ),
      ),
    );
  });

  const resolveDriver = (
    interactive: boolean,
    tty: boolean,
    gate: { readonly yes: boolean; readonly nonInteractive: boolean },
    rendererOption: Option.Option<RendererService>,
    debug: InteractiveDriverGate["debug"] | undefined,
  ): Effect.Effect<PromptDriver | undefined> =>
    deps.resolveDriver === undefined ||
    !interactive ||
    !tty ||
    (Option.isSome(rendererOption) && rendererOption.value.id !== "lando")
      ? Effect.succeed(undefined)
      : Effect.promise(() =>
          (deps.resolveDriver as ResolveInteractionDriver)({
            isTTY: tty,
            yes: gate.yes,
            nonInteractive: gate.nonInteractive,
            ...(debug === undefined ? {} : { debug }),
          }),
        );

  const runBatch = Effect.fnUntraced(function* (
    specs: ReadonlyArray<PromptSpec>,
    options: PromptBatchOptions | undefined,
  ): Effect.fn.Return<EnginePromptAnswers, InteractionError> {
    const parent = (yield* CurrentBatch) ?? callbackBatch.getStore();
    for (let active = parent; active !== undefined; active = active.parent) {
      if (active.open && active.service === promptLock)
        return yield* new InteractionUnavailableError({
          message: "A prompt cannot open while another prompt is waiting for an answer.",
          serviceId: id,
          capability: "prompt",
          remediation: "Ask the next question after the current prompt batch returns.",
        });
    }
    const rendererOption = yield* Effect.serviceOption(Renderer);
    const host = yield* RendererHost;
    const loggerOption = yield* Effect.serviceOption(Logger);
    const runtime = yield* Effect.context<never>();
    const tty = isInteractiveTerminal();
    const gate = resolveGate(options, tty, defaultMode);
    const cwd = options?.cwd ?? process.cwd();
    const explicit = options?.answers ?? {};
    const answersFilePath =
      options?.answersFile === undefined ? undefined : resolve(cwd, options.answersFile);
    const internal = options as InternalPromptBatchOptions | undefined;
    const chrome = internal?.chrome;
    const header = internal?.header;
    const context = internal?.context;
    const contextualConfirm = internal?.contextualConfirm === true;
    const phpComposerCompat = internal?.phpComposerCompat === true;
    const fromFile =
      answersFilePath === undefined
        ? {}
        : yield* Effect.tryPromise({
            try: () => readAnswersFileJson(answersFilePath),
            catch: (cause) =>
              new PromptValidationError({
                message: `Could not load answers file: ${causeMessage(cause)}`,
                promptName: "(answers file)",
                promptType: "text",
                issue: causeMessage(cause),
                remediation: "Pass a readable JSON object of string answers via --answers <file>.",
              }),
          });
    const answers: Record<string, string> = { ...fromFile, ...explicit };
    const debug = Option.isNone(loggerOption)
      ? undefined
      : (message: string, data: Readonly<Record<string, unknown>>): Promise<void> =>
          Effect.runPromiseWith(runtime)(loggerOption.value.debug(message, data).pipe(Effect.ignore));
    const driver = yield* resolveDriver(gate.interactive, tty, gate, rendererOption, debug);
    const reviewed = internal?.reviewed === true;
    const columns = host?.io.terminalColumns ?? ("columns" in stderr ? stderr.columns : undefined);
    // Only the first line has the prompt's own mark before it.
    const width = reviewed && tty && typeof columns === "number" && columns > 2 ? columns - 2 : undefined;
    const wrap = (text: string) =>
      width === undefined
        ? text
        : text
            .split("\n")
            .flatMap((line) => wrapIndentedToWidth(line, width))
            .join("\n");
    const collect: Omit<CollectPromptsOptions, "io"> = {
      prompts: specs.map((spec) => ({ ...spec, message: wrap(spec.message) })) as ReadonlyArray<RecipePrompt>,
      answers,
      yes: gate.yes,
      nonInteractive: gate.nonInteractive,
      cwd,
      ...(chrome === undefined ? {} : { chrome }),
      ...(header === undefined ? {} : { header }),
      ...(context === undefined ? {} : { context }),
      ...(contextualConfirm ? { contextualConfirm: true } : {}),
      ...(phpComposerCompat ? { phpComposerCompat: true } : {}),
      ...(driver === undefined ? {} : { interactiveDriver: driver }),
    };
    const canPaint =
      gate.interactive &&
      !gate.yes &&
      specs.some(({ name }) => !Object.hasOwn(answers, name) || answers[name] === undefined);
    const batch: OpenBatch = { service: promptLock, parent, open: true };
    return yield* promptLock.withPermits(1)(
      withPromptOutput((lease) => {
        const engine = runEngine(collect, {
          renderer: lease === undefined ? rendererOption : Option.some(lease.base),
          host,
          intervene: lease?.intervene ?? Effect.void,
          reviewed,
        });
        return canPaint ? suspendCommandProgress(engine) : engine;
      }).pipe(
        Effect.provideService(CurrentBatch, batch),
        Effect.ensuring(
          Effect.sync(() => {
            batch.open = false;
          }),
        ),
      ),
    );
  });

  const promptAll = Effect.fn("InteractionService.promptAll")(
    (
      specs: ReadonlyArray<PromptSpec>,
      options?: PromptBatchOptions,
    ): Effect.Effect<PromptAnswers, InteractionError> => runBatch(specs, options),
  );

  const prompt = Effect.fn("InteractionService.prompt")(
    (spec: PromptSpec): Effect.Effect<SdkPromptAnswer, InteractionError> =>
      runBatch(
        [spec],
        spec.type === "confirm" ? ({ contextualConfirm: true } as InternalPromptBatchOptions) : undefined,
      ).pipe(Effect.map((answers) => answers[spec.name] as SdkPromptAnswer)),
  );

  const confirm = Effect.fn("InteractionService.confirm")(
    (spec: ConfirmSpec): Effect.Effect<boolean, InteractionError> => {
      const name = spec.name ?? "confirm";
      const promptSpec: PromptSpec = {
        name,
        type: "confirm",
        message: spec.message,
        ...(spec.default === undefined ? {} : { default: spec.default }),
      };
      return runBatch([promptSpec], { ...spec, contextualConfirm: true } as InternalPromptBatchOptions).pipe(
        Effect.map((answers) => answers[name] === true),
      );
    },
  );

  const select = Effect.fn("InteractionService.select")(
    <A extends string | number | boolean>(spec: SelectSpec<A>): Effect.Effect<A, InteractionError> => {
      const name = spec.name ?? "select";
      const promptSpec: PromptSpec = {
        name,
        type: "select",
        message: spec.message,
        choices: spec.choices as ReadonlyArray<PromptChoice>,
        ...(spec.default === undefined ? {} : { default: spec.default }),
      };
      return runBatch([promptSpec], spec).pipe(Effect.map((answers) => answers[name] as A));
    },
  );

  const secret = Effect.fn("InteractionService.secret")(
    (spec: SecretSpec): Effect.Effect<Redacted.Redacted<string>, InteractionError> => {
      const name = spec.name ?? "secret";
      const promptSpec: PromptSpec = { name, type: "secret", message: spec.message };
      return runBatch([promptSpec], spec).pipe(
        Effect.map((answers) => {
          const value = answers[name];
          return Redacted.make(typeof value === "string" ? value : String(value));
        }),
      );
    },
  );

  return InteractionService.of({
    id,
    // The same decision a prompt batch without per-call overrides makes.
    isInteractive: Effect.sync(
      () => resolveGate(undefined, isInteractiveTerminal(), defaultMode).interactive,
    ),
    prompt,
    promptAll,
    confirm,
    select,
    secret,
  });
};

/**
 * The same service, answering for a non-interactive invocation: `isInteractive` is false and
 * prompts without their own interactivity choice resolve as non-interactive. Nested commands that
 * reuse a host's service (event-dispatched commands) use it so they never take the terminal.
 */
export const nonInteractiveView = (service: InteractionServiceShape): InteractionServiceShape => {
  const pinned = <O extends PromptBatchOptions>(options: O): O =>
    options.mode === undefined && options.interactive === undefined
      ? { ...options, mode: "non-interactive" }
      : options;
  return InteractionService.of({
    id: service.id,
    isInteractive: Effect.succeed(false),
    prompt: (spec) =>
      service
        .promptAll([spec], { mode: "non-interactive" })
        .pipe(Effect.map((answers) => answers[spec.name] as SdkPromptAnswer)),
    promptAll: (specs, options) => service.promptAll(specs, pinned(options ?? {})),
    confirm: (spec) => service.confirm(pinned(spec)),
    select: (spec) => service.select(pinned(spec)),
    secret: (spec) => service.secret(pinned(spec)),
  });
};

export const layer: Layer.Layer<InteractionService> = Layer.suspend(() =>
  Layer.succeed(
    InteractionService,
    getInteractionServiceOverride() ??
      makeInteractionService({ resolveDriver: makeDefaultResolveInteractionDriver() }),
  ),
);
