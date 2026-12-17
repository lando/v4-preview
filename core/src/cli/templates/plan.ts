import { join } from "node:path";
import { landofileRuntimeInputs } from "@lando/engine/composition";
import { buildTemplateEngineRegistry } from "@lando/landofile/template-render";
import {
  type CompiledTemplateSource,
  type TemplateManifestError,
  TemplateProjectReadError,
  type TemplateScopes,
  evaluate,
  invalidManifest,
  manifestAt,
  templateStepId,
} from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import type { TemplateRenderContext } from "@lando/sdk/schema";
import { type TemplateEngine, landoTemplateEngine } from "@lando/sdk/template";
import { Effect, Predicate } from "effect";
import { matchingSuffix } from "../../recipes/support-files";
import { type Output, checkOutput, conflict, inventory, policy, readBytes } from "./files";
import { mergeContent } from "./merges";
import { type ResolvedTemplateApplication, enabled } from "./questions";

const utf8 = (content: Uint8Array) =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content),
    catch: () => invalidManifest("Expected UTF-8 text for rendering or merging."),
  });

const renderTemplateFile = Effect.fnUntraced(function* (
  engine: TemplateEngine,
  file: { readonly path: string; readonly bytes: Uint8Array },
  vars: NonNullable<TemplateRenderContext["vars"]>,
  projectHelpers?: TemplateScopes["projectHelpers"],
) {
  const { path, bytes } = file;
  const input = { id: path, source: yield* utf8(bytes) };
  const compiled = yield* (
    engine === landoTemplateEngine && projectHelpers !== undefined
      ? landoTemplateEngine.compile(input, projectHelpers)
      : engine.compile(input)
  ).pipe(mapFailures(() => invalidManifest(`Cannot compile ${path}.`)));
  const rendered = yield* engine
    .render(compiled, { scope: "template", bootstrapLevel: "plugins", env: {}, vars })
    .pipe(
      mapFailures(({ cause }) => {
        const reason =
          engine === landoTemplateEngine &&
          projectHelpers !== undefined &&
          Predicate.hasProperty(cause, "original") &&
          cause.original instanceof TemplateProjectReadError
            ? cause.original.message
            : "Check referenced names.";
        return invalidManifest(`Cannot render ${path}. ${reason}`);
      }),
    );
  return new TextEncoder().encode(rendered);
});

/** Plan one output from an already-validated asset; acquisition and publication stay with the caller. */
export const planFileOutput = Effect.fnUntraced(function* (
  path: string,
  asset: { readonly path: string; readonly bytes: Uint8Array },
  vars: NonNullable<TemplateRenderContext["vars"]>,
  engine: TemplateEngine | undefined,
  onRenderError: (error: TemplateManifestError) => TemplateManifestError,
  projectHelpers?: TemplateScopes["projectHelpers"],
) {
  return engine === undefined
    ? { path, content: asset.bytes, action: "copy" as const }
    : {
        path,
        content: yield* renderTemplateFile(engine, asset, vars, projectHelpers).pipe(
          mapFailures(onRenderError),
        ),
        action: "render" as const,
      };
});

export const checkDistinctOutputs = Effect.fnUntraced(function* (paths: Iterable<string>) {
  const seen = new Set<string>();
  const parents = new Set<string>();
  for (const path of paths) {
    const normalized = path.toLowerCase();
    if (seen.has(normalized) || parents.has(normalized)) return yield* Effect.fail(conflict(path));
    seen.add(normalized);
    const segments = normalized.split("/");
    while (segments.length > 1) {
      segments.pop();
      const parent = segments.join("/");
      if (seen.has(parent)) return yield* Effect.fail(conflict(path));
      parents.add(parent);
    }
  }
});

const outputPath = Effect.fnUntraced(function* (path: string, scopes: TemplateScopes) {
  const segments: string[] = [];
  for (const part of path.split("/")) {
    if (!part) return yield* Effect.fail(policy(path));
    const value = yield* evaluate(part, scopes);
    if (value === "") return undefined;
    if (typeof value !== "string" || value.includes("/")) return yield* Effect.fail(policy(path));
    segments.push(value);
  }
  return segments.join("/");
});

const compileRules = (rules: CompiledTemplateSource["rules"]) =>
  Effect.try({
    try: () => rules.map((rule) => ({ ...rule, glob: new Bun.Glob(rule.match) })),
    catch: () => invalidManifest("Invalid file rule glob."),
  });

interface PlannedStep {
  readonly id: string;
  readonly kind: "files" | "message" | "template";
  readonly active: boolean;
}

export const planFiles = Effect.fn("Template.planFiles")(function* (
  root: ResolvedTemplateApplication,
  children: ReadonlyMap<string, ResolvedTemplateApplication>,
  verifyOutput: typeof checkOutput = checkOutput,
) {
  const engines = buildTemplateEngineRegistry(landofileRuntimeInputs().templates.modules);
  const outputs = new Map<string, Output>();
  const steps: PlannedStep[] = [];
  const messages: string[] = [];
  const planStep = Effect.fnUntraced(function* (
    { scopes, template, prefix }: ResolvedTemplateApplication,
    step: CompiledTemplateSource["steps"][number],
    index: number,
    rules: Effect.Success<ReturnType<typeof compileRules>>,
  ) {
    const id = templateStepId(step, index, prefix);
    const location = `Step ${id}`;
    if ("template" in step)
      return yield* invalidManifest(`${location}: nested templates cannot apply another template.`);
    const active = scopes !== undefined && (yield* enabled(step.when, scopes, location));
    steps.push({
      id,
      kind: "files" in step ? ("files" as const) : ("message" as const),
      active,
    });
    if (!active || scopes === undefined) return;
    if ("message" in step) {
      const message = yield* evaluate(step.message, scopes).pipe(
        mapFailures((error) => manifestAt(location, error)),
      );
      if (typeof message !== "string")
        return yield* Effect.fail(invalidManifest(`${location}: expected message text.`));
      messages.push(message);
      return;
    }
    const directory = step.files.directory;
    // Inheritance changes the asset and rule owner, not the expression scope.
    const parent = template.kind === "local" ? template.parent : undefined;
    const assetOwner =
      template.kind === "local" && template.inheritedStepIndices.has(index)
        ? (template.parent ?? template)
        : template;
    const stepRules = parent !== undefined && assetOwner === template ? [] : rules;
    const merges = template.source.merges.filter(
      (_, mergeIndex) => template.source.assignments[mergeIndex] === index,
    );
    let paths: readonly string[];
    if (assetOwner.kind === "local") {
      paths = yield* inventory(assetOwner.root, directory, merges.length > 0);
    } else {
      const entries = assetOwner.directories.get(directory);
      if (entries === undefined) return yield* Effect.fail(policy(directory));
      paths = [...entries.keys()];
    }
    for (const file of paths) {
      const matches = stepRules.filter((rule) => rule.glob.match(file));
      const when = matches.findLast((rule) => rule.when !== undefined)?.when;
      const replace = matches.findLast((rule) => rule.replace !== undefined)?.replace;
      const render = matches.findLast((rule) => rule.render !== undefined)?.render;
      const mode = matches.findLast((rule) => rule.mode !== undefined)?.mode;
      if (!(yield* enabled(when, scopes, location))) continue;
      const suffix = render === false ? undefined : matchingSuffix(file, engines);
      const engine = typeof render === "string" ? engines.get(render) : suffix?.engine;
      if (
        (typeof render === "string" && !engine) ||
        engine?.capabilities.unsafe ||
        (engine && !engine.capabilities.wholeFile)
      )
        return yield* Effect.fail(
          invalidManifest(`${location}: expected a safe whole-file template engine.`),
        );
      const path = yield* outputPath(suffix ? file.slice(0, -suffix.suffix.length) : file, scopes).pipe(
        mapFailures((error) =>
          error._tag === "TemplateManifestError" ? manifestAt(location, error) : error,
        ),
      );
      if (path === undefined) continue;
      const previous = outputs.get(path);
      if (previous && !replace) return yield* Effect.fail(conflict(path));
      yield* verifyOutput(scopes.destination.path, path);
      let bytes: Uint8Array;
      if (assetOwner.kind === "local") {
        bytes = yield* readBytes(join(assetOwner.root, directory, file));
      } else {
        const stored = assetOwner.directories.get(directory)?.get(file);
        if (stored === undefined) return yield* Effect.fail(policy(file));
        bytes = Buffer.from(stored, "base64");
      }
      const { project, projectHelpers, ...vars } = scopes;
      const rendersWithProject = engine === landoTemplateEngine;
      const output = yield* planFileOutput(
        path,
        { path: file, bytes },
        { ...vars, project: rendersWithProject ? project : {} },
        engine,
        (error) => manifestAt(location, error),
        rendersWithProject ? projectHelpers : undefined,
      );
      outputs.set(path, {
        ...output,
        replaced: previous !== undefined,
        ...(mode === undefined ? {} : { mode }),
      });
    }
    for (const merge of merges) {
      const path = yield* outputPath(merge.path, scopes).pipe(
        mapFailures((error) =>
          error._tag === "TemplateManifestError" ? manifestAt(location, error) : error,
        ),
      );
      if (path === undefined) continue;
      yield* verifyOutput(scopes.destination.path, path);
      const previous = outputs.get(path);
      const text = previous === undefined ? undefined : yield* utf8(previous.content);
      const result = yield* mergeContent(
        { ...merge, path },
        text,
        `${template.source.id}:${scopes.instance}`,
      );
      outputs.set(path, {
        path,
        content: new TextEncoder().encode(result),
        action: "merge",
        ...(previous?.mode === undefined ? {} : { mode: previous.mode }),
      });
    }
  });

  const rootRules = yield* compileRules(root.template.source.rules).pipe(
    mapFailures((error) => manifestAt("Root template", error)),
  );
  for (const [index, step] of root.template.source.steps.entries()) {
    if (!("template" in step)) {
      yield* planStep(root, step, index, rootRules);
      continue;
    }
    const child = children.get(step.id);
    if (child === undefined)
      return yield* invalidManifest(`Step ${step.id}: expected a resolved bundled template.`);
    const active = child.scopes !== undefined;
    steps.push({ id: step.id, kind: "template", active });
    const childRules = active
      ? yield* compileRules(child.template.source.rules).pipe(
          mapFailures((error) => manifestAt(`Step ${step.id}`, error)),
        )
      : [];
    for (const [childIndex, childStep] of child.template.source.steps.entries())
      yield* planStep(child, childStep, childIndex, childRules);
  }
  yield* checkDistinctOutputs(outputs.keys());
  return { outputs: [...outputs.values()], steps, messages };
});
