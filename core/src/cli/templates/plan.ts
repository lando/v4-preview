import { landofileRuntimeInputs } from "@lando/engine/composition";
import { type IgnoreRules, isIgnoredByRules, parseIgnoreRules } from "@lando/git/ignore-rules";
import { buildTemplateEngineRegistry } from "@lando/landofile/template-render";
import {
  type CompiledTemplateSource,
  TemplateProjectReadError,
  type TemplateScopes,
  evaluate,
  invalidManifest,
  manifestAt,
  secretQuestionNames,
  templateStepId,
} from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { type TemplateManifestError, TemplatePolicyError } from "@lando/sdk/errors";
import type { TemplateRenderContext } from "@lando/sdk/schema";
import { type TemplateEngine, landoTemplateEngine } from "@lando/sdk/template";
import { Effect, Predicate, Record, Redacted } from "effect";
import { matchingSuffix } from "../../recipes/support-files";
import { type Output, checkOutput, checkOutputPath, conflict, policy, templateAssets } from "./files";
import { TEMPLATE_LANDOFILE, planLandoPart, validateFinalLandoOutputs } from "./lando-part";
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

const namedSecret = (text: string, secrets: ReadonlySet<string>) =>
  [...secrets].find((name) =>
    new RegExp(`\\banswers\\s*(?:\\.\\s*${name}(?![\\w-])|\\[\\s*["']${name}["']\\s*\\])`, "u").test(text),
  );

/** Only this run's own rules count, so the answer never depends on the machine or an enclosing repository. */
const checkSecretsIgnored = Effect.fnUntraced(function* (outputs: ReadonlyMap<string, Output>) {
  const rules = new Map<string, IgnoreRules>();
  for (const { path, content } of outputs.values())
    if (path === ".gitignore" || path.endsWith("/.gitignore"))
      rules.set(path, parseIgnoreRules(new TextDecoder().decode(content)));
  for (const { path, secret } of outputs.values())
    if (secret && !isIgnoredByRules(rules, path))
      return yield* new TemplatePolicyError({
        message: `Refused to write secret file ${path} because the template's .gitignore files do not ignore it.`,
        remediation: `Add ${path} to a .gitignore file that this template writes.`,
      });
});

const compileRules = (rules: CompiledTemplateSource["rules"]) =>
  Effect.try({
    try: () => rules.map((rule) => ({ ...rule, glob: new Bun.Glob(rule.match) })),
    catch: () => invalidManifest("Invalid file rule glob."),
  });

interface PlannedStep {
  readonly id: string;
  readonly kind: "files" | "message" | "template" | "lando";
  readonly active: boolean;
}

export type TemplateSourceFileDigest = Readonly<
  Pick<Effect.Success<ReturnType<typeof planFileOutput>>, "path" | "action">
> & {
  readonly digest: string;
};

export const planFiles = Effect.fn("Template.planFiles")(function* (
  root: ResolvedTemplateApplication,
  children: ReadonlyMap<string, ResolvedTemplateApplication>,
  verifyOutput: typeof checkOutput = checkOutput,
) {
  const engines = buildTemplateEngineRegistry(landofileRuntimeInputs().templates.modules);
  const outputs = new Map<string, Output>();
  const fileOutputs = new Set<string>();
  const sourceFiles: TemplateSourceFileDigest[] = [];
  const steps: PlannedStep[] = [];
  const messages: string[] = [];
  const fragments: NonNullable<Effect.Success<ReturnType<typeof planLandoPart>>["fragment"]>[] = [];
  const projectDestination = root.scopes?.destination;
  if (projectDestination === undefined) return yield* invalidManifest("Expected an active root template.");
  const writeRoot = projectDestination.path;
  const planStep = Effect.fnUntraced(function* (
    { scopes, secrets, template, prefix, outputPrefix }: ResolvedTemplateApplication,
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
      kind: "files" in step ? "files" : "lando" in step ? "lando" : "message",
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
    if ("lando" in step) {
      const part = template.source.lando;
      if (part === undefined) return yield* invalidManifest(`${location}: expected a Lando part.`);
      const lando = yield* planLandoPart({
        part,
        recipe: "recipe" in template ? template.recipe : undefined,
        scopes,
        projectDestination,
        appName: root.scopes?.instance ?? scopes.instance,
        planned: outputs,
        verifyOutput,
      });
      for (const [path, output] of lando.outputs) {
        fileOutputs.delete(path);
        outputs.set(path, output);
      }
      messages.push(...lando.messages);
      if (lando.fragment !== undefined) fragments.push(lando.fragment);
      return;
    }
    const directory = step.files.directory;
    const secretNames = secretQuestionNames(template.source.questions);
    const inherited = template.kind === "local" ? template.inheritedAssets?.get(index) : undefined;
    const assetOwner = inherited?.source ?? template;
    const stepRules = inherited === undefined ? rules : yield* compileRules(inherited.rules);
    const merges = template.source.merges.filter(
      (_, mergeIndex) => template.source.assignments[mergeIndex] === index,
    );
    const assets = yield* templateAssets(assetOwner, directory, merges.length > 0);
    if (assets.kind === "admitted") {
      // Admitted files render with answers, mode, destination and template only.
      const vars = {
        answers: scopes.answers,
        mode: scopes.mode,
        destination: scopes.destination,
        template: scopes.template,
      };
      for (const file of assets.files) {
        if (outputs.has(file.path)) return yield* conflict(file.path);
        yield* verifyOutput(writeRoot, file.path);
        const bytes = yield* file.read;
        sourceFiles.push({
          path: file.path,
          action: file.rendered ? "render" : "copy",
          digest: sha256Hex(bytes),
        });
        const output = yield* planFileOutput(
          file.path,
          { path: file.path, bytes },
          vars,
          file.rendered ? landoTemplateEngine : undefined,
          assets.renderError,
        );
        fileOutputs.add(file.path);
        outputs.set(file.path, output);
      }
      return;
    }
    for (const file of assets.paths) {
      const matches = stepRules.filter((rule) => rule.glob.match(file));
      const when = matches.findLast((rule) => rule.when !== undefined)?.when;
      const replace = matches.findLast((rule) => rule.replace !== undefined)?.replace;
      const render = matches.findLast((rule) => rule.render !== undefined)?.render;
      const mode = matches.findLast((rule) => rule.mode !== undefined)?.mode;
      const secret = matches.findLast((rule) => rule.secret !== undefined)?.secret === true;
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
      const pathSecret = namedSecret(file, secretNames);
      if (pathSecret !== undefined)
        return yield* invalidManifest(
          `${location}: Question ${pathSecret} is secret, so file path ${file} cannot use its answer.`,
        );
      const renderedPath = yield* outputPath(
        suffix ? file.slice(0, -suffix.suffix.length) : file,
        scopes,
      ).pipe(
        mapFailures((error) =>
          error._tag === "TemplateManifestError" ? manifestAt(location, error) : error,
        ),
      );
      if (renderedPath === undefined) continue;
      const path = outputPrefix === undefined ? renderedPath : `${outputPrefix}/${renderedPath}`;
      if (secret && mode !== undefined && (mode & 0o077) !== 0)
        return yield* invalidManifest(
          `${location}: secret file ${path} must be private to its owner. Remove its rule mode or use "0600".`,
        );
      const previous = outputs.get(path);
      if (previous && (!replace || previous.landoOrigin !== undefined))
        return yield* Effect.fail(conflict(path));
      yield* verifyOutput(writeRoot, path);
      const bytes = yield* assets.read(file);
      const { project, projectHelpers, ...vars } = scopes;
      const rendersWithProject = engine === landoTemplateEngine;
      const name =
        secret || engine === undefined
          ? undefined
          : namedSecret(new TextDecoder().decode(bytes), secretNames);
      const unmarked =
        name === undefined
          ? undefined
          : invalidManifest(
              `Cannot render ${file}. Question ${name} is secret. Add a rule that matches ${file} with secret: true.`,
            );
      // Other engines can render a missing name as empty text instead of failing.
      if (unmarked !== undefined && !rendersWithProject) return yield* manifestAt(location, unmarked);
      const output = yield* planFileOutput(
        path,
        { path: file, bytes },
        {
          ...vars,
          ...(secret
            ? { answers: { ...scopes.answers, ...Record.map(secrets, (value) => Redacted.value(value)) } }
            : {}),
          project: rendersWithProject ? project : {},
        },
        engine,
        (error) => manifestAt(location, unmarked ?? error),
        rendersWithProject ? projectHelpers : undefined,
      );
      fileOutputs.add(path);
      outputs.set(path, {
        ...output,
        replaced: previous !== undefined,
        ...(secret ? { mode: mode ?? 0o600, secret } : mode === undefined ? {} : { mode }),
      });
    }
    for (const merge of merges) {
      const renderedPath = yield* outputPath(merge.path, scopes).pipe(
        mapFailures((error) =>
          error._tag === "TemplateManifestError" ? manifestAt(location, error) : error,
        ),
      );
      if (renderedPath === undefined) continue;
      const path = outputPrefix === undefined ? renderedPath : `${outputPrefix}/${renderedPath}`;
      const previous = outputs.get(path);
      if (previous?.landoOrigin !== undefined) return yield* conflict(path);
      yield* checkOutputPath(writeRoot, path);
      if (previous === undefined) yield* verifyOutput(writeRoot, path);
      const text = previous === undefined ? undefined : yield* utf8(previous.content);
      const result = yield* mergeContent(
        { ...merge, path },
        text,
        `${template.source.id}:${scopes.instance}`,
      );
      fileOutputs.add(path);
      outputs.set(path, {
        path,
        content: new TextEncoder().encode(result),
        action: "merge",
        ...(previous?.mode === undefined ? {} : { mode: previous.mode }),
        ...(previous?.secret === undefined ? {} : { secret: previous.secret }),
      });
    }
  });

  function* stepsInOrder(application: ResolvedTemplateApplication): Generator<{
    readonly application: ResolvedTemplateApplication;
    readonly step: CompiledTemplateSource["steps"][number];
    readonly index: number;
  }> {
    for (const [index, step] of application.template.source.steps.entries()) {
      yield { application, step, index };
      if ("template" in step) {
        const child = children.get(templateStepId(step, index, application.prefix));
        if (child !== undefined) yield* stepsInOrder(child);
      }
    }
  }
  const ruleSets = new Map<ResolvedTemplateApplication, Effect.Success<ReturnType<typeof compileRules>>>();
  for (const { application, step, index } of stepsInOrder(root)) {
    if ("template" in step) {
      const id = templateStepId(step, index, application.prefix);
      const child = children.get(id);
      if (child === undefined) return yield* invalidManifest(`Step ${id}: expected a resolved template.`);
      steps.push({ id, kind: "template", active: child.scopes !== undefined });
      continue;
    }
    let rules = ruleSets.get(application);
    if (rules === undefined) {
      rules =
        application.scopes === undefined
          ? []
          : yield* compileRules(application.template.source.rules).pipe(
              mapFailures((error) => manifestAt(application.prefix ?? "Root template", error)),
            );
      ruleSets.set(application, rules);
    }
    yield* planStep(application, step, index, rules);
  }
  const landofile = outputs.get(TEMPLATE_LANDOFILE);
  if (landofile !== undefined)
    yield* validateFinalLandoOutputs(
      writeRoot,
      outputs,
      fragments.map(({ path }) => path),
    );
  yield* checkDistinctOutputs(outputs.keys());
  yield* checkSecretsIgnored(outputs);
  // Publish the Landofile after the fragment and recipe support files.
  if (landofile !== undefined) {
    outputs.delete(TEMPLATE_LANDOFILE);
    outputs.set(TEMPLATE_LANDOFILE, landofile);
  }
  return {
    outputs: [...outputs.values()],
    hasFileOutputs: fileOutputs.size > 0,
    sourceFiles,
    steps,
    messages,
    fragments,
  };
});
