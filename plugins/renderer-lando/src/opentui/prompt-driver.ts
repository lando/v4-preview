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

const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

type OpenTuiPromptDriver = {
  readonly readRaw: (request: unknown, signal?: AbortSignal) => Promise<string>;
  readonly declines: (promptType: string) => boolean;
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
  return {
    declines: isDeclinedType,
    readRaw: async (request: unknown, signal?: AbortSignal): Promise<string> => {
      if (isAborted(signal)) throw makePromptCancelledError();
      const typedRequest = request as PromptDriverRequestLike;
      const type = readPromptType(typedRequest);
      if (isDeclinedType(type)) throw new Error(`driver declines ${type}`);
      const availability = getOpenTuiSubstrateAvailability();
      if (!availability.available) throw makeUnavailableError(availability.cause);

      let mod: OpenTuiModuleLike;
      let renderer: RendererLike;
      const terminal = deps.stdout ?? process.stderr;
      try {
        mod = await loadModule();
        renderer = await (deps.createRenderer?.(mod) ??
          mod.createCliRenderer({
            stdin: deps.stdin,
            stdout: deps.noColor === true ? monochromePromptTerminal(terminal) : terminal,
            remote: false,
            exitOnCtrlC: false,
            // Lando owns signals and settles the prompt itself; a renderer OpenTUI destroys on SIGINT
            // would leave the prompt waiting forever.
            exitSignals: [],
            screenMode: "main-screen",
            useMouse: false,
            targetFps: 30,
          }));
      } catch (cause) {
        throw makeUnavailableError(
          recordOpenTuiSubstrateFailure(
            cause instanceof Error
              ? cause
              : new Error("OpenTUI initialization failed with a non-Error cause.", { cause }),
          ),
        );
      }

      const onResize = (): void => renderer.resize?.(terminal.columns, terminal.rows);
      if (deps.noColor === true) installMonochromePromptAdapters(mod, renderer);
      terminal.on("resize", onResize);
      if (terminal === process.stderr) process.on("SIGWINCH", onResize);
      let cancelListener: ((key: KeyEventLike) => void) | undefined;
      let abortListener: (() => void) | undefined;
      let disposePrompt: PromptDisposer | undefined;
      let promptOutcome:
        | { readonly ok: true; readonly value: string }
        | { readonly ok: false; readonly cause: unknown };
      try {
        if (isAborted(signal)) throw makePromptCancelledError();
        try {
          startRenderer(renderer);
        } catch (cause) {
          throw makeUnavailableError(
            recordOpenTuiSubstrateFailure(
              cause instanceof Error
                ? cause
                : new Error("OpenTUI startup failed with a non-Error cause.", { cause }),
            ),
          );
        }
        const value = await new Promise<string>((resolve, reject) => {
          let settled = false;
          const settle = (callback: () => void): void => {
            if (settled) return;
            settled = true;
            callback();
          };
          const done = (value: string): void => settle(() => resolve(value));
          const cancel = (): void => settle(() => reject(makePromptCancelledError()));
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
          disposePrompt = buildPrompt(
            { ...mod, theme: createPromptTheme(mod, deps.noColor === true) },
            renderer,
            typedRequest,
            done,
          );
          renderer.requestRender?.();
        });
        promptOutcome = { ok: true, value };
      } catch (cause) {
        promptOutcome = {
          ok: false,
          cause:
            cause instanceof Error
              ? cause
              : new Error("OpenTUI prompt failed with a non-Error cause.", { cause }),
        };
      }

      let cleanupCause: unknown;
      terminal.off("resize", onResize);
      if (terminal === process.stderr) processEvents.off("SIGWINCH", onResize);
      try {
        if (cancelListener !== undefined) removeListener(renderer.keyInput, "keypress", cancelListener);
      } catch (cause) {
        cleanupCause = cause;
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
      try {
        renderer.destroy();
        await renderer.closed;
      } catch (cause) {
        cleanupCause ??= cause;
      }
      if (cleanupCause !== undefined) {
        recordOpenTuiSubstrateFailure(
          cleanupCause instanceof Error
            ? cleanupCause
            : new Error("OpenTUI renderer cleanup failed with a non-Error cause.", {
                cause: cleanupCause,
              }),
        );
      }
      if (!promptOutcome.ok) throw promptOutcome.cause;
      return promptOutcome.value;
    },
  };
}
