/**
 * `@lando/sdk/renderer` — pluggable terminal-renderer contracts.
 *
 * The default user-facing renderer (`lando`) ships as the bundled internal
 * `@lando/renderer-lando` plugin, which owns the renderer implementation
 * (task-tree painter, keybindings, formatters, event routing) and exports it as
 * a finished {@link RendererContribution}. Core resolves that contribution
 * through its bundled-renderer registry instead of assembling the renderer from
 * parts. A third-party renderer plugin follows `@lando/renderer-lando` as the
 * reference implementation: it exports a `RendererContribution` named `renderer`
 * built entirely from SDK contracts, without importing core internals.
 *
 * Runtime schema exports (`RendererCapabilities` and snapshot constants) are
 * re-exported for plugin authors; raw OpenTUI probing is never published here.
 */
import type { Layer } from "effect";

import type { ColorMode } from "../schema/renderer-mode.ts";
import type { EventService, Renderer } from "../services/index.ts";

export {
  DEFAULT_KEYMAP_BINDINGS,
  KeymapConfig,
  type KeymapConfig as KeymapConfigType,
  type KeymapSurface,
  RENDERER_ACTION_SURFACE,
  RendererActionId,
  type RendererActionId as RendererActionIdType,
  RendererKeyBinding,
  type RendererKeyBinding as RendererKeyBindingType,
  RendererKeyChord,
  type RendererKeyChord as RendererKeyChordType,
  RendererKeyChordPattern,
  RendererKeyName,
  type RendererKeyName as RendererKeyNameType,
  decodeKeymapConfig,
} from "../schema/keymap.ts";
export { validateKeymapConfigConflicts } from "../schema/keymap-conflict.ts";
export {
  RENDERER_CAPABILITIES_COLOR,
  RENDERER_CAPABILITIES_NONE,
  RENDERER_CAPABILITIES_TTY,
  RendererCapabilities,
  type RendererCapabilities as RendererCapabilitiesType,
} from "../schema/renderer-capabilities.ts";
export {
  PanelView,
  type PanelView as PanelViewType,
  type RendererPanel,
  RendererPanelContext,
  type RendererPanelContext as RendererPanelContextType,
  RendererPanelId,
  type RendererPanelId as RendererPanelIdType,
  RendererPanelManifestEntry,
  type RendererPanelManifestEntry as RendererPanelManifestEntryType,
  RendererPanelSize,
  type RendererPanelSize as RendererPanelSizeType,
  RendererPanelSlot,
  type RendererPanelSlot as RendererPanelSlotType,
  RendererPanelWatch,
  type RendererPanelWatch as RendererPanelWatchType,
  StyledSpan,
  type StyledSpan as StyledSpanType,
  StyledSpanTone,
  type StyledSpanTone as StyledSpanToneType,
} from "../schema/renderer-panel.ts";
export * from "./format.ts";
export { hostApprovalItemLines, hostApprovalLimits } from "./host-approval-text.ts";
export { projectTextLine, projectTextLines, quoteProjectText } from "./project-text.ts";
export {
  describeFailure,
  escapeDiagnosticText,
  formatDiagnosticPaths,
  formatStructuredIssue,
} from "./validation-issue-text.ts";

/**
 * Narration-only terminal access. Event consumers cannot write command stdout.
 * All terminal metadata describes stderr, independently of redirected results.
 */
export interface RendererNarrationIO {
  readonly writeStderr: (chunk: string) => void;
  /** Stderr terminal stream; undefined degrades to line mode. */
  readonly externalOutputStream?: NodeJS.WriteStream;
  /** `true` engages the interactive task-tree tail; `undefined`/`false` falls back to plain. */
  readonly isTTY?: boolean;
  /** Resolved color mode for both streams; absent means `auto`. */
  readonly colorMode?: ColorMode;
  /** Terminal width used by the TTY tail to account for wrapped rows. */
  readonly terminalColumns?: number | undefined;
  /** Terminal height used to bound the expanded task-detail tail. */
  readonly terminalRows?: number | undefined;
  /** Subscribe to raw keypress chunks; returns an unsubscribe that restores input state. */
  readonly subscribeInput?: (onKey: (raw: string) => void) => () => void;
}

const NARRATION_OPTIONAL_KEYS = [
  "externalOutputStream",
  "isTTY",
  "colorMode",
  "terminalColumns",
  "terminalRows",
  "subscribeInput",
] as const satisfies ReadonlyArray<keyof RendererNarrationIO>;

export interface StreamStyle {
  /** Terminal layout such as boxed notices and dimmed details. */
  readonly styled: boolean;
  /** Chromatic SGR on top of the layout. */
  readonly color: boolean;
}

/**
 * How one stream paints under a resolved color mode: a terminal or `always`
 * gets terminal styling, and `never` keeps that styling colorless.
 */
export const streamStyle = (isTTY: boolean, mode: ColorMode = "auto"): StreamStyle => {
  const styled = isTTY || mode === "always";
  return { styled, color: styled && mode !== "never" };
};

const narrationViews = new WeakMap<RendererNarrationIO, RendererNarrationIO>();
const narrationViewSet = new WeakSet<RendererNarrationIO>();

/**
 * Cached narration-only view of an IO object. The view has no stdout writer at
 * runtime, reads stderr metadata live from its source, and is stable per
 * source, so state keyed by IO identity stays shared between a Renderer
 * service and its event consumer. A view projects to itself.
 */
export const narrationIO = (io: RendererNarrationIO): RendererNarrationIO => {
  if (narrationViewSet.has(io)) return io;
  const cached = narrationViews.get(io);
  if (cached !== undefined) return cached;
  const view: RendererNarrationIO = { writeStderr: (chunk) => io.writeStderr(chunk) };
  for (const key of NARRATION_OPTIONAL_KEYS) {
    if (!(key in io)) continue;
    Object.defineProperty(view, key, {
      enumerable: true,
      get: () => {
        const value: unknown = Reflect.get(io, key);
        return typeof value === "function" ? value.bind(io) : value;
      },
    });
  }
  Object.freeze(view);
  narrationViews.set(io, view);
  narrationViewSet.add(view);
  return view;
};

/** Full service IO. Only the Renderer output channel owns stdout. */
export interface RendererIO extends RendererNarrationIO {
  readonly writeStdout: (chunk: string | Uint8Array) => void;
  readonly writeStderr: (chunk: string | Uint8Array) => void;
  /** Result formatting and payload suspension use stdout, not the narration terminal. */
  readonly stdoutIsTTY?: boolean;
  readonly stdoutColumns?: number | undefined;
}

export interface InteractivePromptSession {
  readonly readRaw: (request: unknown, signal?: AbortSignal) => Promise<string>;
  readonly close: () => Promise<void>;
}

export interface InteractivePromptDriver {
  readonly readRaw: (request: unknown, signal?: AbortSignal) => Promise<string>;
  /**
   * Prompt types (or prompt type + rendering mode pairs, such as contextual
   * `"confirm"` mode) the driver never renders. A batch holding one of them is
   * asked through line input as a whole, so the driver and line input never
   * read stdin in the same batch.
   */
  readonly declines?: (promptType: string, mode?: string) => boolean;
  /** True when the driver can represent omitted optional answers for select and confirm prompts. */
  readonly supportsOmission?: boolean;
  /** Open one renderer session shared across all prompts in a batch so transitions do not flicker. */
  readonly openSession?: (signal?: AbortSignal) => Promise<InteractivePromptSession>;
}

/**
 * A resolved renderer contribution: the `Renderer` service layer and the
 * event-consumer layer for a given {@link RendererIO}, both built and owned by
 * the contributing plugin. A renderer plugin exports one of these as `renderer`.
 */
export interface RendererContribution {
  readonly id: string;
  readonly makeService: (io: RendererIO) => Layer.Layer<Renderer>;
  readonly makeEventConsumer: (io: RendererNarrationIO) => Layer.Layer<never, never, EventService>;
  readonly makeNotificationConsumer?: (io: RendererNarrationIO) => Layer.Layer<never, never, EventService>;
  readonly loadInteractivePromptDriver?: (options?: {
    readonly noColor?: boolean;
  }) => Promise<InteractivePromptDriver>;
}
