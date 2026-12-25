/**
 * Resolver for the OpenTUI-backed interactive prompt driver.
 *
 * The rich driver lives in the bundled `@lando/renderer-lando` plugin and is
 * reached only through a lazy dynamic import so OpenTUI never lands on the
 * cold-start static graph. Compiled binaries package the target OpenTUI native
 * assets, while loading or probing failures still degrade to the line reader.
 *
 * Resolution returns `undefined` — meaning "use the line-based prompt path" —
 * unless every gate passes: real TTY stdin and stderr, not CI, and no `--yes` /
 * `--no-interactive` deterministic override. Any import/probe failure also
 * yields `undefined`, so a missing or broken renderer plugin can never break a
 * command.
 *
 * Lives under `core/src/interaction/` (not `core/src/cli/`) so the default
 * `InteractionServiceLayer.layer` can wire it in as its rich-driver seam without a
 * cli→core layering inversion.
 */

import { activeColorMode } from "@lando/engine/runtime/cli-options";
import { envColorMode } from "@lando/renderer/color";
import type { InteractivePromptDriver, RendererContribution } from "@lando/sdk/renderer";
import {
  PromptCancelledError,
  type PromptDriver,
  type PromptDriverSession,
  PromptGoBackError,
} from "../recipes/prompts/driver";

interface RendererPluginModule {
  readonly loadInteractivePromptDriver?: RendererContribution["loadInteractivePromptDriver"];
}

export interface InteractiveDriverGate {
  readonly isTTY: boolean;
  readonly yes?: boolean;
  readonly nonInteractive?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly importRendererPlugin?: () => Promise<RendererPluginModule>;
  readonly debug?: (message: string, data: Readonly<Record<string, unknown>>) => Promise<void>;
}

const DEGRADATION_NOTICE = "OpenTUI prompts degraded to line input for this process.";
const UNAVAILABLE_ERROR_NAME = "OpenTuiPromptUnavailableError";
let openTuiPromptDriverAvailable = true;

export const isCi = (env: NodeJS.ProcessEnv): boolean => {
  const value = env.CI;
  return value !== undefined && value !== "" && value !== "false" && value !== "0";
};

const isCancellation = (cause: unknown): boolean =>
  cause instanceof Error && cause.name === "PromptCancelledError";

const isGoBack = (cause: unknown): boolean => cause instanceof Error && cause.name === "PromptGoBackError";

const isUnavailable = (cause: unknown): boolean =>
  cause instanceof Error && cause.name === UNAVAILABLE_ERROR_NAME;

const unavailableError = (): Error => {
  const error = new Error(DEGRADATION_NOTICE);
  error.name = UNAVAILABLE_ERROR_NAME;
  return error;
};

const degradeOpenTuiPrompts = async (gate: InteractiveDriverGate, cause: unknown): Promise<void> => {
  if (!openTuiPromptDriverAvailable) return;
  openTuiPromptDriverAvailable = false;
  await gate.debug?.(DEGRADATION_NOTICE, { cause });
};

const runAdapted = async <T>(gate: InteractiveDriverGate, run: () => Promise<T>): Promise<T> => {
  if (!openTuiPromptDriverAvailable) throw unavailableError();
  try {
    return await run();
  } catch (cause) {
    if (isCancellation(cause)) {
      throw new PromptCancelledError(cause instanceof Error ? cause.message : undefined);
    }
    if (isGoBack(cause)) {
      throw new PromptGoBackError(cause instanceof Error ? cause.message : undefined);
    }
    if (isUnavailable(cause)) await degradeOpenTuiPrompts(gate, cause);
    throw cause;
  }
};

const adaptDriver = (raw: InteractivePromptDriver, gate: InteractiveDriverGate): PromptDriver => {
  const openRawSession = raw.openSession?.bind(raw);
  return {
    declines: (type, mode) => !openTuiPromptDriverAvailable || raw.declines?.(type, mode) === true,
    ...(raw.supportsOmission === true ? { supportsOmission: true } : {}),
    readRaw: (request, signal) => runAdapted(gate, () => raw.readRaw(request, signal)),
    ...(openRawSession === undefined
      ? {}
      : {
          openSession: async (signal): Promise<PromptDriverSession> => {
            const session = await runAdapted(gate, () => openRawSession(signal));
            return {
              readRaw: (request, readSignal) => runAdapted(gate, () => session.readRaw(request, readSignal)),
              close: async () => {
                try {
                  await session.close();
                } catch (cause) {
                  if (isUnavailable(cause)) await degradeOpenTuiPrompts(gate, cause);
                  throw cause;
                }
              },
            };
          },
        }),
  };
};

export const resolveInteractivePromptDriver = async (
  gate: InteractiveDriverGate,
): Promise<PromptDriver | undefined> => {
  const env = gate.env ?? process.env;
  if (!gate.isTTY) return undefined;
  if (gate.yes === true) return undefined;
  if (gate.nonInteractive === true) return undefined;
  if (isCi(env)) return undefined;
  if (env.LANDO_NO_OPENTUI_PROMPTS === "1") return undefined;
  if (!openTuiPromptDriverAvailable) return undefined;

  try {
    const importPlugin =
      gate.importRendererPlugin ??
      (async (): Promise<RendererPluginModule> => {
        const { BUNDLED_RENDERER_MODULES } = await import("../plugins/generated/renderers");
        const contribution = BUNDLED_RENDERER_MODULES.find((module) =>
          module.renderers?.has("lando"),
        )?.renderers?.get("lando");
        return contribution ?? {};
      });
    const mod = await importPlugin();
    const loader = mod.loadInteractivePromptDriver;
    if (typeof loader !== "function") {
      await degradeOpenTuiPrompts(
        gate,
        new Error("Renderer plugin has no interactive prompt driver loader."),
      );
      return undefined;
    }
    const colorMode = activeColorMode() ?? envColorMode(env);
    return adaptDriver(await loader({ noColor: colorMode === "never" }), gate);
  } catch (cause) {
    await degradeOpenTuiPrompts(
      gate,
      cause instanceof Error
        ? cause
        : new Error("Renderer plugin loading failed with a non-Error cause.", { cause }),
    );
    return undefined;
  }
};

export const resetInteractivePromptDegradationForTest = (): void => {
  openTuiPromptDriverAvailable = true;
};
