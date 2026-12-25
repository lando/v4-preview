import { isDeclinedType, readPromptType } from "./prompt-choice.ts";
import { buildPrompt } from "./prompt-controls.ts";
import type {
  KeyEventLike,
  OpenTuiModuleLike,
  OpenTuiPromptDriverDeps,
  PromptDriverRequestLike,
  RendererLike,
} from "./prompt-driver-types.ts";
import { type PromptDisposer, removeListener } from "./prompt-listeners.ts";
import { installMonochromePromptAdapters, monochromePromptTerminal } from "./prompt-monochrome.ts";
import { createPromptTheme } from "./prompt-theme.ts";
import { getOpenTuiSubstrateAvailability, recordOpenTuiSubstrateFailure } from "./substrate-availability.ts";

export type {
  OpenTuiModuleLike,
  OpenTuiPromptDriverDeps,
  RendererLike,
} from "./prompt-driver-types.ts";

declare const __LANDO_OPENTUI_NATIVE_ROOT__: string;

const processEvents: NodeJS.EventEmitter = process;

const publishLoaderProbe = (phase: "attempt" | "ready"): void => {
  const probe = Reflect.get(globalThis, Symbol.for("@lando/test/opentui-loader-probe"));
  if (typeof probe !== "function") return;
  const nativeRoot =
    phase === "ready" && typeof __LANDO_OPENTUI_NATIVE_ROOT__ !== "undefined"
      ? __LANDO_OPENTUI_NATIVE_ROOT__
      : undefined;
  Reflect.apply(probe, undefined, [
    {
      phase,
      specifier: "@opentui/core",
      ...(nativeRoot === undefined ? {} : { nativeRoot }),
    },
  ]);
};

let loadOpenTuiModulePromise: Promise<OpenTuiModuleLike> | undefined;

export const loadOpenTuiModule = async (): Promise<OpenTuiModuleLike> => {
  if (loadOpenTuiModulePromise === undefined) {
    loadOpenTuiModulePromise = (async () => {
      publishLoaderProbe("attempt");
      const mod: unknown = await import("@opentui/core");
      publishLoaderProbe("ready");
      return mod as OpenTuiModuleLike;
    })();
  }
  return loadOpenTuiModulePromise;
};

const makeUnavailableError = (cause?: unknown): Error => {
  const error = new Error("OpenTUI prompt driver is unavailable for this process.", { cause });
  error.name = "OpenTuiPromptUnavailableError";
  return error;
};

const makePromptCancelledError = (): Error => {
  const error = new Error("Prompt cancelled");
  error.name = "PromptCancelledError";
  return error;
};

const makePromptGoBackError = (): Error => {
  const error = new Error("Navigate to previous prompt.");
  error.name = "PromptGoBackError";
  return error;
};

const asError = (cause: unknown, message: string): Error =>
  cause instanceof Error ? cause : new Error(message, { cause });

const isOneNonAsciiCharacter = (text: string): boolean =>
  [...text].length === 1 && (text.codePointAt(0) ?? 0) > 0x7f;

/**
 * Under the Kitty keyboard protocol, Ctrl+С on a Cyrillic layout arrives as `с` with the US-layout `c` in
 * `baseCode`. Like OpenTUI's key bindings, fall back to the base key only when the typed key is one non-ASCII
 * character, so Dvorak Ctrl+J (physical C) does not cancel.
 */
const isCtrlC = (key: KeyEventLike): boolean => {
  if (key.ctrl !== true) return false;
  if (key.name === "c") return true;
  return (
    key.name !== undefined &&
    isOneNonAsciiCharacter(key.name) &&
    key.baseCode !== undefined &&
    String.fromCodePoint(key.baseCode).toLowerCase() === "c"
  );
};

const isCancellationKey = (key: KeyEventLike): boolean =>
  key.name === "escape" || isCtrlC(key) || key.sequence === "\u0003";

const isGoBackKey = (key: KeyEventLike): boolean => key.name === "tab" && key.shift === true;

const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

const combineSignals = (
  first: AbortSignal | undefined,
  second: AbortSignal | undefined,
): AbortSignal | undefined => {
  if (first === undefined) return second;
  if (second === undefined) return first;
  return AbortSignal.any([first, second]);
};

type OpenTuiPromptSession = {
  readonly readRaw: (request: unknown, signal?: AbortSignal) => Promise<string>;
  readonly close: () => Promise<void>;
};

type OpenTuiPromptDriver = {
  readonly readRaw: (request: unknown, signal?: AbortSignal) => Promise<string>;
  readonly declines: (promptType: string, mode?: string) => boolean;
  readonly supportsOmission: true;
  readonly openSession: (signal?: AbortSignal) => Promise<OpenTuiPromptSession>;
};

const runPromptOnRenderer = (
  themedMod: OpenTuiModuleLike & { readonly theme: ReturnType<typeof createPromptTheme> },
  renderer: RendererLike,
  typedRequest: PromptDriverRequestLike,
  signal: AbortSignal | undefined,
): {
  readonly promise: Promise<string>;
  readonly cleanup: () => unknown;
} => {
  let cancelListener: ((key: KeyEventLike) => void) | undefined;
  let backListener: ((key: KeyEventLike) => void) | undefined;
  let abortListener: (() => void) | undefined;
  let disposePrompt: PromptDisposer | undefined;
  const promise = new Promise<string>((resolve, reject) => {
    let settled = false;
    const settle = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      callback();
    };
    const done = (value: string): void => settle(() => resolve(value));
    const cancel = (): void => settle(() => reject(makePromptCancelledError()));
    const goBack = (): void => settle(() => reject(makePromptGoBackError()));

    if (typedRequest.step?.canGoBack === true) {
      backListener = (key: KeyEventLike): void => {
        if (key.defaultPrevented === true || !isGoBackKey(key)) return;
        key.preventDefault?.();
        goBack();
      };
      if (renderer.keyInput.prependListener !== undefined) {
        renderer.keyInput.prependListener("keypress", backListener);
      } else {
        renderer.keyInput.on("keypress", backListener);
      }
    }

    cancelListener = (key: KeyEventLike): void => {
      if (key.defaultPrevented === true) return;
      if (isCancellationKey(key)) cancel();
    };
    if (signal !== undefined) {
      abortListener = cancel;
      signal.addEventListener("abort", abortListener, { once: true });
      if (signal.aborted) {
        cancel();
        return;
      }
    }
    renderer.keyInput.on("keypress", cancelListener);
    disposePrompt = buildPrompt(themedMod, renderer, typedRequest, done);
    renderer.requestRender?.();
  });

  const cleanup = (): unknown => {
    let cleanupCause: unknown;
    try {
      if (backListener !== undefined) removeListener(renderer.keyInput, "keypress", backListener);
    } catch (cause) {
      cleanupCause = cause;
    }
    try {
      if (cancelListener !== undefined) removeListener(renderer.keyInput, "keypress", cancelListener);
    } catch (cause) {
      cleanupCause ??= cause;
    }
    try {
      if (abortListener !== undefined) signal?.removeEventListener("abort", abortListener);
    } catch (cause) {
      cleanupCause ??= cause;
    }
    try {
      disposePrompt?.();
    } catch (cause) {
      cleanupCause ??= cause;
    }
    return cleanupCause;
  };

  return { promise, cleanup };
};

export function createOpenTuiPromptDriver(): OpenTuiPromptDriver;
export function createOpenTuiPromptDriver<R extends RendererLike>(
  deps: OpenTuiPromptDriverDeps<R>,
): OpenTuiPromptDriver;
export function createOpenTuiPromptDriver(deps: OpenTuiPromptDriverDeps = {}): OpenTuiPromptDriver {
  const loadModule = deps.loadModule ?? loadOpenTuiModule;
  const startRenderer =
    deps.startRenderer ??
    ((renderer: RendererLike): void => {
      renderer.start?.();
    });
  const cliRendererOptions = (terminal: NodeJS.WriteStream) => ({
    stdin: deps.stdin,
    stdout: deps.noColor === true ? monochromePromptTerminal(terminal) : terminal,
    remote: false,
    exitOnCtrlC: false,
    // Lando owns signals and settles the prompt itself; a renderer OpenTUI destroys on SIGINT
    // would leave the prompt waiting forever.
    exitSignals: [],
    screenMode: "main-screen",
    consoleMode: "disabled",
    openConsoleOnError: false,
    useMouse: false,
    targetFps: 30,
  });

  const openSession = async (sessionSignal?: AbortSignal): Promise<OpenTuiPromptSession> => {
    if (isAborted(sessionSignal)) throw makePromptCancelledError();
    const availability = getOpenTuiSubstrateAvailability();
    if (!availability.available) throw makeUnavailableError(availability.cause);

    let mod: OpenTuiModuleLike;
    let renderer: RendererLike;
    const terminal = deps.stdout ?? process.stderr;
    try {
      mod = await loadModule();
      renderer = await (deps.createRenderer?.(mod) ?? mod.createCliRenderer(cliRendererOptions(terminal)));
    } catch (cause) {
      throw makeUnavailableError(
        recordOpenTuiSubstrateFailure(
          asError(cause, "OpenTUI initialization failed with a non-Error cause."),
        ),
      );
    }

    const onResize = (): void => {
      // A 0x0 resize means the PTY is not sized yet; keep the last known size.
      if (terminal.columns > 0 && terminal.rows > 0) renderer.resize?.(terminal.columns, terminal.rows);
    };
    if (deps.noColor === true) installMonochromePromptAdapters(mod, renderer);
    terminal.on("resize", onResize);
    if (terminal === process.stderr) process.on("SIGWINCH", onResize);

    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      let cleanupCause: unknown;
      terminal.off("resize", onResize);
      if (terminal === process.stderr) processEvents.off("SIGWINCH", onResize);
      try {
        renderer.destroy();
        await renderer.closed;
      } catch (cause) {
        cleanupCause = cause;
      }
      if (cleanupCause !== undefined) {
        recordOpenTuiSubstrateFailure(
          asError(cleanupCause, "OpenTUI renderer cleanup failed with a non-Error cause."),
        );
      }
    };

    if (isAborted(sessionSignal)) {
      await close();
      throw makePromptCancelledError();
    }
    try {
      startRenderer(renderer);
    } catch (cause) {
      await close();
      throw makeUnavailableError(
        recordOpenTuiSubstrateFailure(asError(cause, "OpenTUI startup failed with a non-Error cause.")),
      );
    }

    const themedMod = { ...mod, theme: createPromptTheme(mod, deps.noColor === true) };

    const readRaw = async (request: unknown, readSignal?: AbortSignal): Promise<string> => {
      const signal = combineSignals(sessionSignal, readSignal);
      if (isAborted(signal)) throw makePromptCancelledError();
      const typedRequest = request as PromptDriverRequestLike;
      const type = readPromptType(typedRequest);
      if (isDeclinedType(type, typedRequest.mode)) throw new Error(`driver declines ${type}`);
      if (closed) throw makeUnavailableError(new Error("OpenTUI prompt session is already closed."));
      const currentAvailability = getOpenTuiSubstrateAvailability();
      if (!currentAvailability.available) throw makeUnavailableError(currentAvailability.cause);

      const active = runPromptOnRenderer(themedMod, renderer, typedRequest, signal);
      let promptOutcome:
        | { readonly ok: true; readonly value: string }
        | { readonly ok: false; readonly cause: unknown };
      try {
        promptOutcome = { ok: true, value: await active.promise };
      } catch (cause) {
        promptOutcome = {
          ok: false,
          cause: asError(cause, "OpenTUI prompt failed with a non-Error cause."),
        };
      }
      const cleanupCause = active.cleanup();
      if (cleanupCause !== undefined) {
        recordOpenTuiSubstrateFailure(
          asError(cleanupCause, "OpenTUI prompt cleanup failed with a non-Error cause."),
        );
      }
      if (!promptOutcome.ok) throw promptOutcome.cause;
      return promptOutcome.value;
    };

    return { readRaw, close };
  };

  return {
    declines: isDeclinedType,
    supportsOmission: true,
    openSession,
    readRaw: async (request: unknown, signal?: AbortSignal): Promise<string> => {
      if (isAborted(signal)) throw makePromptCancelledError();
      const typedRequest = request as PromptDriverRequestLike;
      const type = readPromptType(typedRequest);
      if (isDeclinedType(type, typedRequest.mode)) throw new Error(`driver declines ${type}`);
      const availability = getOpenTuiSubstrateAvailability();
      if (!availability.available) throw makeUnavailableError(availability.cause);

      let mod: OpenTuiModuleLike;
      let renderer: RendererLike;
      const terminal = deps.stdout ?? process.stderr;
      try {
        mod = await loadModule();
        renderer = await (deps.createRenderer?.(mod) ?? mod.createCliRenderer(cliRendererOptions(terminal)));
      } catch (cause) {
        throw makeUnavailableError(
          recordOpenTuiSubstrateFailure(
            asError(cause, "OpenTUI initialization failed with a non-Error cause."),
          ),
        );
      }

      const onResize = (): void => {
        // A 0x0 resize means the PTY is not sized yet; keep the last known size.
        if (terminal.columns > 0 && terminal.rows > 0) renderer.resize?.(terminal.columns, terminal.rows);
      };
      if (deps.noColor === true) installMonochromePromptAdapters(mod, renderer);
      terminal.on("resize", onResize);
      if (terminal === process.stderr) process.on("SIGWINCH", onResize);
      let cleanupPrompt: (() => unknown) | undefined;
      let promptOutcome:
        | { readonly ok: true; readonly value: string }
        | { readonly ok: false; readonly cause: unknown };
      try {
        if (isAborted(signal)) throw makePromptCancelledError();
        try {
          startRenderer(renderer);
        } catch (cause) {
          throw makeUnavailableError(
            recordOpenTuiSubstrateFailure(asError(cause, "OpenTUI startup failed with a non-Error cause.")),
          );
        }
        const themedMod = { ...mod, theme: createPromptTheme(mod, deps.noColor === true) };
        const active = runPromptOnRenderer(themedMod, renderer, typedRequest, signal);
        cleanupPrompt = active.cleanup;
        promptOutcome = { ok: true, value: await active.promise };
      } catch (cause) {
        promptOutcome = {
          ok: false,
          cause: asError(cause, "OpenTUI prompt failed with a non-Error cause."),
        };
      }

      terminal.off("resize", onResize);
      if (terminal === process.stderr) processEvents.off("SIGWINCH", onResize);
      let cleanupCause = cleanupPrompt?.();
      try {
        renderer.destroy();
        await renderer.closed;
      } catch (cause) {
        cleanupCause ??= cause;
      }
      if (cleanupCause !== undefined) {
        recordOpenTuiSubstrateFailure(
          asError(cleanupCause, "OpenTUI renderer cleanup failed with a non-Error cause."),
        );
      }
      if (!promptOutcome.ok) throw promptOutcome.cause;
      return promptOutcome.value;
    },
  };
}
