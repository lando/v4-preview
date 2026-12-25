export interface PromptSpecLike {
  name: string;
  type: string;
  message: string;
  default?: unknown;
  choices?: ReadonlyArray<unknown>;
  validate?: unknown;
}

export interface PromptFooterLineLike {
  readonly id: string;
  readonly render: (raw: string) => string;
}

export interface PromptStepSummaryItemLike {
  readonly label: string;
  readonly value: string;
}

export interface PromptStepContextLike {
  readonly index: number;
  readonly total: number;
  readonly canGoBack: boolean;
  readonly header?: string;
  readonly summary: ReadonlyArray<PromptStepSummaryItemLike>;
}

export interface PromptDriverRequestLike {
  prompt: PromptSpecLike;
  mode: "normal" | "manual-choice" | "confirm";
  defaultRaw?: string;
  initialRaw?: string;
  issue?: string;
  choices?: ReadonlyArray<unknown>;
  /** 0-based indices of `choices` a select or multiselect starts on, resolved by the runtime. */
  selected?: ReadonlyArray<number>;
  help?: string;
  footer?: ReadonlyArray<PromptFooterLineLike>;
  omittable?: boolean;
  step?: PromptStepContextLike;
}

export interface KeyEventLike {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  shift?: boolean;
  meta?: boolean;
  /** Kitty keyboard protocol: the code point of the same physical key on the US layout. */
  baseCode?: number;
  defaultPrevented?: boolean;
  preventDefault?(): void;
}

/**
 * Structural listener whose argument tuple is inferred per call. Generic over
 * the tuple so a specific handler (`(index: number) => void`) fits the emitter
 * seam while OpenTUI's own `(...args: any[]) => void` emitter stays assignable.
 */
export type EventListenerLike<A extends ReadonlyArray<unknown>> = (...args: A) => void;

export interface EventEmitterLike {
  on<A extends ReadonlyArray<unknown>>(event: string, listener: EventListenerLike<A>): unknown;
  prependListener?<A extends ReadonlyArray<unknown>>(event: string, listener: EventListenerLike<A>): unknown;
  off?<A extends ReadonlyArray<unknown>>(event: string, listener: EventListenerLike<A>): unknown;
  removeListener?<A extends ReadonlyArray<unknown>>(event: string, listener: EventListenerLike<A>): unknown;
}

export interface RenderableLike extends EventEmitterLike {
  add?(child: unknown, index?: number): unknown;
  remove?(child: unknown): unknown;
  focus?(): unknown;
  blur?(): unknown;
  destroy?(): unknown;
  destroyRecursively?(): unknown;
  content?: string | { readonly chunks?: ReadonlyArray<unknown> };
  title?: string | undefined;
  width?: number | string;
  height?: number | string;
  gap?: number | `${number}%` | null | undefined;
  flexDirection?: string | null | undefined;
  visible?: boolean;
}

export interface InputRenderableLike extends RenderableLike {
  value: string;
  selectAll?(): boolean;
}

export interface TextareaRenderableLike extends RenderableLike {
  plainText: string;
}

export interface SelectOptionLike {
  name: string;
  description: string;
  value?: unknown;
}

export interface SelectRenderableLike extends RenderableLike {
  options: SelectOptionLike[];
  getSelectedIndex(): number;
  setSelectedIndex?(index: number): unknown;
  setTabWidth?(tabWidth: number): unknown;
}

export interface RendererLike {
  root: RenderableLike;
  keyInput: EventEmitterLike;
  width: number;
  height: number;
  start?(): unknown;
  addPostProcessFn?(
    process: (
      buffer: {
        readonly buffers: { readonly fg: Uint16Array; readonly bg: Uint16Array };
      },
      deltaTime: number,
    ) => void,
  ): void;
  requestRender?(): unknown;
  resize?(width: number, height: number): void;
  /** Restores the terminal asynchronously; await `closed` before the next writer uses it. */
  destroy(): void;
  /** Settles after destruction writes the remaining output and restores the terminal. */
  readonly closed: Promise<void>;
  on?(event: string, listener: EventListenerLike<ReadonlyArray<unknown>>): unknown;
  off?(event: string, listener: EventListenerLike<ReadonlyArray<unknown>>): unknown;
}

/**
 * OpenTUI renderables are constructed with the concrete renderer context `Ctx`
 * (`CliRenderer implements RenderContext`); `Ctx` is a type parameter so the
 * seam never restates OpenTUI's `RenderContext` surface.
 */
interface ConstructorLike<Ctx, T> {
  new (renderer: Ctx, options: object): T;
}

export interface OpenTuiModuleLike<R extends RendererLike = RendererLike> {
  readonly RGBA: {
    defaultForeground(): { readonly buffer: Uint16Array };
    defaultBackground(): { readonly buffer: Uint16Array };
  };
  createCliRenderer(config: object): Promise<R>;
  BoxRenderable: ConstructorLike<R, RenderableLike>;
  TextRenderable: ConstructorLike<R, RenderableLike>;
  InputRenderable: ConstructorLike<R, InputRenderableLike>;
  TextareaRenderable: ConstructorLike<R, TextareaRenderableLike>;
  SelectRenderable: ConstructorLike<R, SelectRenderableLike>;
  TabSelectRenderable: ConstructorLike<R, SelectRenderableLike>;
  InputRenderableEvents: { ENTER: string; INPUT: string; CHANGE: string };
  SelectRenderableEvents: { ITEM_SELECTED: string; SELECTION_CHANGED: string };
  TabSelectRenderableEvents: { ITEM_SELECTED: string; SELECTION_CHANGED?: string };
}

export interface OpenTuiPromptDriverDeps<R extends RendererLike = RendererLike> {
  readonly noColor?: boolean;
  loadModule?: () => Promise<OpenTuiModuleLike<R>>;
  createRenderer?: (mod: OpenTuiModuleLike<R>) => Promise<R>;
  /** Production starts the live paint loop; test harness drives frames manually so it injects a no-op. */
  startRenderer?: (renderer: R) => void;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
}
