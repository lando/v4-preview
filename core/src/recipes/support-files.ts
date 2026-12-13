import { basename, normalize, sep } from "node:path";
import { LANDOFILE_NAME, LANDOFILE_TS_NAME } from "@lando/landofile/discovery";
import { buildTemplateEngineRegistry } from "@lando/landofile/template-render";
import { mapFailures } from "@lando/sdk/command-result";
import type { RecipeOptionValue } from "@lando/sdk/schema";
import type { CompiledTemplate, TemplateEngine } from "@lando/sdk/template";
import { Effect } from "effect";
import type { CompiledRecipeFile } from "./compiled-source";
import { RecipeInitBlockedError } from "./init-pipeline/errors";
import { auxiliaryDestination } from "./init-pipeline/files";

const reserved = new Set<string>([LANDOFILE_NAME, LANDOFILE_TS_NAME]);
const invalidFile = (path: string, reason: string, remediation: string) =>
  new RecipeInitBlockedError({
    stage: "validate",
    message: `Recipe support file ${JSON.stringify(path)}: ${reason}. No scaffold was written.`,
    remediation,
  });

const registry = async () => {
  const [, { landofileRuntimeInputs }] = await Promise.all([
    import("../runtime/engine-composition"),
    import("@lando/engine/composition"),
  ]);
  const { modules } = landofileRuntimeInputs().templates;
  return buildTemplateEngineRegistry(
    modules.length > 0 ? modules : (await import("../plugins/generated/bundled")).BUNDLED_PLUGIN_MODULES,
  );
};

export const matchingSuffix = (path: string, engines: ReadonlyMap<string, TemplateEngine>) => {
  let selected: { readonly engine: TemplateEngine; readonly suffix: string } | undefined;
  for (const engine of engines.values()) {
    for (const suffix of engine.extensions) {
      if (
        suffix !== "" &&
        path.endsWith(suffix) &&
        (selected === undefined || suffix.length > selected.suffix.length)
      )
        selected = { engine, suffix };
    }
  }
  return selected;
};

interface FilePlan {
  readonly file: CompiledRecipeFile;
  readonly destination: string;
  readonly mode: number;
  readonly engine: TemplateEngine | undefined;
  readonly template: CompiledTemplate | undefined;
}

const templateFailure = (
  path: string,
  operation: "compilation" | "rendering",
  { line, column }: { readonly line?: number | undefined; readonly column?: number | undefined },
) => {
  const location =
    line === undefined ? "" : ` at line ${line}${column === undefined ? "" : `, column ${column}`}`;
  return invalidFile(
    path,
    `template ${operation} failed${location}`,
    "Check the template syntax and use only defined app and options values.",
  );
};

const compileSupportTemplate = Effect.fnUntraced(function* (
  file: CompiledRecipeFile,
  engine: TemplateEngine,
) {
  const path = file.value.src;
  const source = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.content),
    catch: () => invalidFile(path, "template text is not valid UTF-8", "Save the template as UTF-8."),
  });
  return yield* engine
    .compile({ id: path, source })
    .pipe(mapFailures((error) => templateFailure(path, "compilation", error)));
});

/** Validate the static inventory even when the caller has not answered every question. */
export const planRecipeSupportFiles = Effect.fnUntraced(function* (
  files: readonly CompiledRecipeFile[],
  appRoot: string,
): Effect.fn.Return<readonly FilePlan[], RecipeInitBlockedError> {
  if (files.length === 0) return [];
  const engines = yield* Effect.promise(registry);
  const paths = [...reserved];
  const plan: FilePlan[] = [];
  for (const file of files) {
    const { src, dest, mode: authoredMode } = file.value;
    const match = matchingSuffix(src, engines);
    if (match !== undefined && (match.engine.capabilities.unsafe || !match.engine.capabilities.wholeFile))
      return yield* Effect.fail(
        invalidFile(src, "the selected engine cannot render safe whole files", "Use a .tmpl source file."),
      );
    const destination = normalize(
      match !== undefined && dest.endsWith(match.suffix) ? dest.slice(0, -match.suffix.length) : dest,
    );
    yield* Effect.try({
      try: () => auxiliaryDestination(appRoot, destination),
      catch: () =>
        invalidFile(
          dest,
          "the destination is outside the project",
          "Set dest to a relative file path inside the project.",
        ),
    });
    if (
      reserved.has(basename(destination)) ||
      paths.some(
        (old) =>
          old === destination ||
          old.startsWith(`${destination}${sep}`) ||
          destination.startsWith(`${old}${sep}`),
      )
    )
      return yield* Effect.fail(
        invalidFile(dest, "output paths conflict", "Use a unique destination other than a Landofile."),
      );
    paths.push(destination);
    const mode = authoredMode === undefined ? 0o644 : Number.parseInt(authoredMode, 8);
    if (authoredMode !== undefined && (!/^[0-7]{3,4}$/.test(authoredMode) || mode > 0o777))
      return yield* Effect.fail(
        invalidFile(dest, "the requested mode is unsafe", "Use an octal mode such as 0644 or 0755."),
      );
    const engine = match?.engine;
    const template =
      engine !== undefined && file.value.when === undefined
        ? yield* compileSupportTemplate(file, engine)
        : undefined;
    plan.push({ file, destination, mode, engine, template });
  }
  return plan;
});

export const renderRecipeSupportFiles = Effect.fnUntraced(function* (options: {
  readonly plan: readonly FilePlan[];
  readonly appName: string;
  readonly answers: Readonly<Record<string, RecipeOptionValue>>;
  readonly evaluateWhen: (when: string | undefined) => boolean;
}) {
  const outputs: Array<{ destination: string; mode: number; content: Uint8Array }> = [];
  for (const { file, destination, mode, engine, template } of options.plan) {
    const active = yield* Effect.try({
      try: () => options.evaluateWhen(file.value.when),
      catch: () =>
        invalidFile(
          file.value.src,
          "the condition did not yield a boolean",
          "Use a boolean expression over options.",
        ),
    });
    if (!active) continue;
    let content = file.content;
    if (engine !== undefined) {
      const compiled = template ?? (yield* compileSupportTemplate(file, engine));
      const output = yield* engine
        .render(compiled, {
          bootstrapLevel: "app",
          scope: "recipe",
          env: {},
          vars: { app: { name: options.appName }, options: options.answers },
        })
        .pipe(mapFailures((error) => templateFailure(file.value.src, "rendering", error)));
      content = new TextEncoder().encode(output);
    }
    outputs.push({ destination, mode, content });
  }
  return outputs;
});
