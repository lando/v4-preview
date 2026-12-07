import { mapFailures } from "@lando/sdk/command-result";
import { LandofileParseError } from "@lando/sdk/errors";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import type { TemplateRenderContext } from "@lando/sdk/schema";
import { type TemplateEngine, landoTemplateEngine } from "@lando/sdk/template";
/**
 * Pre-parse Landofile template rendering.
 *
 * A Landofile MAY opt into whole-file template rendering by declaring a
 * template engine on its first content line:
 *
 * ```yaml
 * template: lando
 * name: {{ env.APP_NAME }}
 * ```
 *
 * Rendering runs BEFORE YAML parse because a whole-file template body is not
 * valid YAML. The directive line is blanked (not deleted) before rendering so
 * the engine sees the same line count — template syntax/render errors surface
 * with the user's TEMPLATE-SOURCE line numbers — and so the synthetic
 * `template:` key never reaches the strict `LandofileShape` decode.
 *
 * Default is `none`: with no directive the raw content is returned unchanged,
 * so existing Landofiles are byte-for-byte unaffected.
 *
 * Template failures (`TemplateCompileError` / `TemplateRenderError` / unresolved
 * engine) are mapped to `LandofileParseError` here, at the parse seam, so the
 * `LandofileService.discover` error union remains unchanged.
 */
import { Effect } from "effect";

import type { EnvironmentRecorder } from "./environment-dependencies.ts";
import { hostExpressionEnvironment } from "./recipe-expressions.ts";

/** A resolved set of template engines, keyed by engine id. */
export type TemplateEngineRegistry = ReadonlyMap<string, TemplateEngine>;

/** Engine id that explicitly opts OUT of rendering (same as no directive). */
const NONE_ENGINE = "none";

/**
 * A leading template directive: an UNINDENTED `template: <engine-id>` line.
 * Engine ids are lower-case kebab (`[a-z][a-z0-9-]*`), case-sensitive — the
 * same shape engines declare for their `id`.
 */
const DIRECTIVE_PATTERN = /^template:[ \t]*([a-z][a-z0-9-]*)[ \t]*$/;

export interface TemplateDirective {
  readonly engineId: string;
  /** 0-based index of the directive line in the source. */
  readonly lineIndex: number;
}

/**
 * Detect a leading `template: <engine>` directive. Leading blank lines and
 * full-line `#` comments are skipped; the directive must be the FIRST real
 * content line. Anything else (e.g. a normal `name:` first key) means no
 * directive — raw YAML.
 */
export const detectTemplateDirective = (content: string): TemplateDirective | undefined => {
  const lines = content.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    const trimmed = raw.trim();
    if (trimmed === "") continue;
    if (trimmed.startsWith("#")) continue;
    // `split("\n")` leaves a trailing `\r` on CRLF files and a BOM on line 0;
    // strip both so a Windows-authored directive still matches (column-0 intact).
    const candidate = (index === 0 ? raw.replace(/^\uFEFF/, "") : raw).replace(/\r$/, "");
    const match = candidate.match(DIRECTIVE_PATTERN);
    if (match === null) return undefined;
    return { engineId: match[1] as string, lineIndex: index };
  }
  return undefined;
};

/** Blank a single line in place (keeping the newline) to preserve line count. */
const blankLine = (content: string, lineIndex: number): string => {
  const lines = content.split("\n");
  lines[lineIndex] = "";
  return lines.join("\n");
};

/** Registry from descriptor modules. The built-in engine cannot be overridden. */
export const buildTemplateEngineRegistry = (
  modules: ReadonlyArray<LandoPluginModule>,
): TemplateEngineRegistry => {
  const registry = new Map<string, TemplateEngine>([[landoTemplateEngine.id, landoTemplateEngine]]);
  for (const plugin of modules) {
    if (plugin.templateEngines === undefined) continue;
    for (const [id, engine] of plugin.templateEngines) {
      if (!registry.has(id)) registry.set(id, engine);
    }
  }
  return registry;
};

const DEFAULT_TEMPLATE_ENGINE_REGISTRY = buildTemplateEngineRegistry([]);

const parseError = (
  filePath: string,
  message: string,
  line: number | undefined,
  column: number | undefined,
  cause?: unknown,
  remediation?: string,
): LandofileParseError =>
  new LandofileParseError({
    message,
    filePath,
    line,
    column,
    remediation:
      remediation ??
      (line === undefined
        ? `Correct the template in ${filePath}.`
        : `Correct the template in ${filePath} at line ${line}.`),
    ...(cause === undefined ? {} : { cause }),
  });

/** Minimal pre-planning render context — no `service.*` / `info.*`. */
const defaultRenderContext = (): TemplateRenderContext => ({
  bootstrapLevel: "app",
  env: hostExpressionEnvironment(),
  scope: "landofile",
});

export interface RenderLandofileTemplateOptions {
  readonly filePath: string;
  readonly content: string;
  readonly registry?: TemplateEngineRegistry;
  /** Override the render context (default: env-only, app level). */
  readonly context?: TemplateRenderContext;
  /**
   * When set, `context.env` (or the default env) is the recorder view so template
   * reads record environment dependencies. Pass the raw env only when no recorder.
   */
  readonly environmentRecorder?: EnvironmentRecorder;
}

export const renderLandofileDocument = (options: RenderLandofileTemplateOptions) => {
  const { filePath, content } = options;
  const directive = detectTemplateDirective(content);
  if (directive === undefined) return Effect.succeed({ content, rendered: false });

  const blanked = blankLine(content, directive.lineIndex);
  if (directive.engineId === NONE_ENGINE) return Effect.succeed({ content: blanked, rendered: false });

  const registry = options.registry ?? DEFAULT_TEMPLATE_ENGINE_REGISTRY;
  const engine =
    directive.engineId === landoTemplateEngine.id ? landoTemplateEngine : registry.get(directive.engineId);
  const directiveLine = directive.lineIndex + 1;
  if (engine === undefined) {
    const available = [...new Set([landoTemplateEngine.id, ...registry.keys()])].sort();
    const retiredHandlebars = directive.engineId === "handlebars";
    const message = retiredHandlebars
      ? "The Handlebars engine is no longer bundled with Lando."
      : `Unknown template engine "${directive.engineId}".`;
    const remediation = retiredHandlebars
      ? "Use template: lando for control flow or template: mustache for a Mustache template. See the Lando template engines guide."
      : `Install the matching plugin or use one of: ${available.join(", ")}.`;
    return Effect.fail(
      parseError(filePath, `${message} ${remediation}`, directiveLine, 1, undefined, remediation),
    );
  }

  const base = options.context ?? defaultRenderContext();
  const env =
    options.environmentRecorder === undefined
      ? base.env
      : (options.environmentRecorder.view as Readonly<Record<string, string>>);
  const context: TemplateRenderContext = { ...base, env };
  return engine.compile({ id: filePath, source: blanked }).pipe(
    mapFailures((error) => parseError(filePath, error.message, error.line, error.column, error.cause)),
    Effect.flatMap((compiled) =>
      engine
        .render(compiled, context)
        .pipe(
          mapFailures((error) => parseError(filePath, error.message, error.line, error.column, error.cause)),
        ),
    ),
    // Only identical text proves the engine preserved positions. The blanked
    // directive cannot contain a YAML key, and leaves all other sites intact.
    Effect.map((content) => ({ content, rendered: content !== blanked })),
  );
};

export const renderLandofileTemplate = (options: RenderLandofileTemplateOptions) =>
  renderLandofileDocument(options).pipe(Effect.map(({ content }) => content));
