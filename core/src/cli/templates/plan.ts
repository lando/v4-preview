import { relative, sep } from "node:path";
import { landofileRuntimeInputs } from "@lando/engine/composition";
import { type IgnoreRules, isIgnoredByRules, parseIgnoreRules } from "@lando/git/ignore-rules";
import type { PresentLandofileLayer } from "@lando/landofile/layers";
import { buildTemplateEngineRegistry } from "@lando/landofile/template-render";
import { isPathWithin } from "@lando/paths";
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
import { contentLines, insertedLines } from "./added-lines";
import { isAlreadyApplied, outputAdmission, settleOutputs } from "./already-applied";
import { type ExistingFileReader, emptyExistingFileReader } from "./existing-file";
import {
  type AdmittedFile,
  type Output,
  TEMPLATE_LANDOFILE,
  checkOutput,
  checkOutputPath,
  conflict,
  policy,
  templateAssets,
} from "./files";
import {
  type PlannedFragmentInfo,
  validateAddLandoOutputs,
  validateFinalLandoOutputs,
} from "./lando-authority";
import { composeAddLandoBefore } from "./lando-candidate";
import { manualIncludeMessage, planLandoPart, rebuildRootLandoOutput } from "./lando-part";
import { mergeConflicts } from "./merge-conflicts";
import { mergeContent, renderMerge } from "./merges";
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

/** Only the project's own rules count, so the answer never depends on the machine or an enclosing repository. */
const checkSecretsIgnored = Effect.fnUntraced(function* (
  outputs: ReadonlyMap<string, Output>,
  existingFiles: ExistingFileReader,
  mode: TemplateScopes["mode"],
) {
  const rules = new Map<string, IgnoreRules>();
  for (const { path, secret } of outputs.values()) {
    if (!secret) continue;
    const folders = path.split("/").slice(0, -1);
    for (let depth = 0; depth <= folders.length; depth++) {
      const file = [...folders.slice(0, depth), ".gitignore"].join("/");
      const content = (outputs.get(file) ?? (yield* existingFiles(file)))?.content;
      if (content !== undefined) rules.set(file, parseIgnoreRules(new TextDecoder().decode(content)));
    }
    if (isIgnoredByRules(rules, path)) continue;
    return yield* new TemplatePolicyError(
      mode === "add"
        ? {
            message: `Refused to write secret file ${path} because the project's .gitignore files do not ignore it.`,
            remediation: `Add ${path} to the project's .gitignore and rerun, or have the template merge it in.`,
          }
        : {
            message: `Refused to write secret file ${path} because the template's .gitignore files do not ignore it.`,
            remediation: `Add ${path} to a .gitignore file that this template writes.`,
          },
    );
  }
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

/** Fingerprint the same source bytes the caller consumes, before any rendering. */
export const readAdmittedFile = Effect.fnUntraced(function* (file: AdmittedFile) {
  const bytes = yield* file.read;
  const sourceFile: TemplateSourceFileDigest = {
    path: file.path,
    action: file.rendered ? "render" : "copy",
    digest: sha256Hex(bytes),
  };
  return { bytes, sourceFile };
});

export interface PlanFilesOptions {
  readonly projectRoot: string;
  readonly appName?: string;
  readonly existingFiles?: ExistingFileReader;
  readonly existingLayers?: readonly PresentLandofileLayer[];
  readonly loadedConfigPaths?: ReadonlySet<string>;
  /** Secret answers are placeholders, so a secret file cannot be compared with the project's copy. */
  readonly preview?: boolean;
}

const loadedConfigPolicyError = (path: string) =>
  new TemplatePolicyError({
    message: `Refused template write to ${path}: this file is loaded by the project's Landofile.`,
    remediation:
      "Landofile changes belong in the template's Lando part (lando.fragment), not in files or merges.",
  });

export const planFiles = Effect.fn("Template.planFiles")(function* (
  root: ResolvedTemplateApplication,
  children: ReadonlyMap<string, ResolvedTemplateApplication>,
  options: PlanFilesOptions,
) {
  const existingFiles = options.existingFiles ?? emptyExistingFileReader;
  const existingLayers = options.existingLayers ?? [];
  const engines = buildTemplateEngineRegistry(landofileRuntimeInputs().templates.modules);
  const outputs = new Map<string, Output>();
  const unchangedMerges = new Set<string>();
  const fileOutputs = new Set<string>();
  const sourceFiles: TemplateSourceFileDigest[] = [];
  const steps: PlannedStep[] = [];
  const messages: string[] = [];
  const fragments: PlannedFragmentInfo[] = [];
  if (root.scopes === undefined) return yield* invalidManifest("Expected an active root template.");
  const writeRoot = options.projectRoot;
  const mode = root.scopes.mode;
  const appName = options.appName ?? root.scopes.instance;
  const failConflict = (path: string) => conflict(path, { mode });
  const admitOutput = outputAdmission({ root: writeRoot, mode, existingFiles });

  const loadedConfigPaths = new Set<string>(options.loadedConfigPaths ?? []);
  if (mode === "add" && existingLayers.length > 0) {
    const pre = yield* composeAddLandoBefore(writeRoot, existingFiles);
    if (pre.status === "composed") {
      for (const included of pre.document.provenance.localIncludePaths) {
        if (isPathWithin(writeRoot, included)) {
          loadedConfigPaths.add(relative(writeRoot, included).split(sep).join("/").toLowerCase());
        }
      }
    }
  }
  const rejectLoadedConfig = (path: string) =>
    loadedConfigPaths.has(path.toLowerCase()) ? Effect.fail(loadedConfigPolicyError(path)) : Effect.void;

  /** Record the added lines of the Landofile and its fragments. Merges already recorded theirs. */
  const withAddedLines = Effect.fnUntraced(function* (output: Output) {
    if (output.landoOrigin !== undefined)
      return { ...output, added: contentLines(yield* utf8(output.content)) };
    if (output.path !== TEMPLATE_LANDOFILE || output.expectedBeforeDigest === undefined) return output;
    const before = yield* existingFiles(output.path);
    if (before === undefined) return output;
    return { ...output, added: insertedLines(yield* utf8(before.content), yield* utf8(output.content)) };
  });

  const planStep = Effect.fnUntraced(function* (
    {
      scopes,
      secrets,
      template,
      prefix,
      outputPrefix,
      explicitAnswers,
      deferredMappedDependents,
    }: ResolvedTemplateApplication,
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
      const expressionMappedDependents =
        deferredMappedDependents ??
        ("expressionMappedDependents" in template ? template.expressionMappedDependents : undefined);
      const lando = yield* planLandoPart({
        part,
        recipe: "recipe" in template ? template.recipe : undefined,
        scopes,
        projectRoot: writeRoot,
        appName,
        planned: outputs,
        existingFiles,
        existingLayers,
        admitOutput,
        ...(prefix === undefined ? {} : { prefix }),
        ...(explicitAnswers === undefined ? {} : { explicitAnswers }),
        ...(expressionMappedDependents === undefined ? {} : { expressionMappedDependents }),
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
        const path = outputPrefix === undefined ? file.path : `${outputPrefix}/${file.path}`;
        yield* rejectLoadedConfig(path);
        if (outputs.has(path)) return yield* failConflict(path);
        const occupied = yield* admitOutput(path);
        const { bytes, sourceFile } = yield* readAdmittedFile(file);
        sourceFiles.push(sourceFile);
        const output = yield* planFileOutput(
          path,
          { path: file.path, bytes },
          vars,
          file.rendered ? landoTemplateEngine : undefined,
          assets.renderError,
        );
        fileOutputs.add(path);
        outputs.set(path, { ...output, ...(occupied === undefined ? {} : { occupied }) });
      }
      return;
    }
    for (const file of assets.paths) {
      const matches = stepRules.filter((rule) => rule.glob.match(file));
      const when = matches.findLast((rule) => rule.when !== undefined)?.when;
      const replace = matches.findLast((rule) => rule.replace !== undefined)?.replace;
      const render = matches.findLast((rule) => rule.render !== undefined)?.render;
      const fileMode = matches.findLast((rule) => rule.mode !== undefined)?.mode;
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
      if (secret && fileMode !== undefined && (fileMode & 0o077) !== 0)
        return yield* invalidManifest(
          `${location}: secret file ${path} must be private to its owner. Remove its rule mode or use "0600".`,
        );
      yield* rejectLoadedConfig(path);
      const previous = outputs.get(path);
      if (
        previous &&
        (previous.expectedBeforeDigest !== undefined || !replace || previous.landoOrigin !== undefined)
      )
        return yield* Effect.fail(failConflict(path));
      const occupied = yield* admitOutput(path, secret);
      const bytes = yield* assets.read(file);
      const { project, projectHelpers, ...vars } = scopes;
      const rendersWithProject = engine === landoTemplateEngine;
      const name =
        secret || engine === undefined
          ? undefined
          : namedSecret(new TextDecoder().decode(bytes), secretNames);
      // Rendering can't catch this: a fallback or another engine turns the missing answer into ordinary text.
      if (name !== undefined)
        return yield* manifestAt(
          location,
          invalidManifest(
            `Cannot render ${file}. Question ${name} is secret. Add a rule that matches ${file} with secret: true.`,
          ),
        );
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
        (error) => manifestAt(location, error),
        rendersWithProject ? projectHelpers : undefined,
      );
      fileOutputs.add(path);
      outputs.set(path, {
        ...output,
        replaced: previous !== undefined,
        ...(secret ? { mode: fileMode ?? 0o600, secret } : fileMode === undefined ? {} : { mode: fileMode }),
        ...(occupied === undefined ? {} : { occupied }),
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
      yield* rejectLoadedConfig(path);
      const previous = outputs.get(path);
      if (previous?.landoOrigin !== undefined) return yield* failConflict(path);
      yield* checkOutputPath(path);
      let text: string | undefined;
      let base: Pick<Output, "mode" | "secret" | "expectedBeforeDigest" | "occupied" | "added"> = {};
      if (previous !== undefined) {
        text = yield* utf8(previous.content);
        const { mode: previousMode, secret, expectedBeforeDigest, occupied, added } = previous;
        base = {
          ...(previousMode === undefined ? {} : { mode: previousMode }),
          ...(secret === undefined ? {} : { secret }),
          ...(expectedBeforeDigest === undefined ? {} : { expectedBeforeDigest }),
          ...(occupied === undefined ? {} : { occupied }),
          ...(added === undefined ? {} : { added }),
        };
      } else {
        const existing = yield* existingFiles(path);
        if (existing !== undefined) {
          text = yield* utf8(existing.content).pipe(
            mapFailures(() => mergeConflicts(path, "project").encoding()),
          );
          base = { mode: existing.mode, expectedBeforeDigest: existing.digest };
        } else {
          yield* checkOutput(writeRoot, path, mode);
        }
      }
      const marker = `${template.source.id}:${scopes.instance}`;
      const rendered = yield* renderMerge(merge, path, scopes, { location, marker });
      // Every key rendered to nothing, so there is nothing to add and no file to create.
      if (rendered.format !== "text" && Object.keys(rendered.set).length === 0) continue;
      const { content, added } = yield* mergeContent(
        rendered,
        text,
        marker,
        previous === undefined ? "project" : "run",
      ).pipe(
        // An earlier merge in this run also carries the project's own text. Blame the run only for its part.
        Effect.tapError(() =>
          previous?.expectedBeforeDigest === undefined
            ? Effect.void
            : Effect.gen(function* () {
                const existing = yield* existingFiles(path);
                if (existing !== undefined)
                  yield* mergeContent(rendered, yield* utf8(existing.content), marker, "project");
              }),
        ),
      );
      if (content === text) {
        unchangedMerges.add(path);
        continue;
      }
      fileOutputs.add(path);
      outputs.set(path, {
        path,
        content: new TextEncoder().encode(content),
        action: "merge",
        ...base,
        ...(base.expectedBeforeDigest === undefined ? {} : { added: [...(base.added ?? []), ...added] }),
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

  if (mode === "add") {
    const gapReason =
      "automatic inclusion was skipped because part of the project's Landofile configuration could not be inspected offline";
    // A fragment the project already loads stays loaded, so it needs no check and is never left out.
    const loaded = (path: string) => {
      const output = outputs.get(path);
      return output !== undefined && isAlreadyApplied(output) && loadedConfigPaths.has(path.toLowerCase());
    };
    while (fragments.length > 0 || outputs.has(TEMPLATE_LANDOFILE)) {
      const { downgradeToManual } = yield* validateAddLandoOutputs({
        root: writeRoot,
        outputs,
        fragments: fragments.filter(({ path }) => !loaded(path)),
        existingFiles,
      });
      if (downgradeToManual.size === 0) break;
      const updated = fragments.map((fragment) => {
        if (!downgradeToManual.has(fragment.path)) return fragment;
        messages.push(manualIncludeMessage(fragment.root, fragment.path, gapReason));
        return { ...fragment, included: false };
      });
      fragments.splice(0, fragments.length, ...updated);
      const remainingIncluded = fragments.filter((f) => f.included).map((f) => f.path);
      const rebuilt = yield* rebuildRootLandoOutput({
        projectRoot: writeRoot,
        appName,
        existingFiles,
        existingLayers,
        currentRootOutput: outputs.get(TEMPLATE_LANDOFILE),
        includedPaths: remainingIncluded,
      });
      if (rebuilt === undefined) outputs.delete(TEMPLATE_LANDOFILE);
      else outputs.set(TEMPLATE_LANDOFILE, rebuilt);
    }
  } else {
    const landofile = outputs.get(TEMPLATE_LANDOFILE);
    if (landofile !== undefined)
      yield* validateFinalLandoOutputs(
        writeRoot,
        outputs,
        fragments.map(({ path }) => path),
      );
  }
  yield* checkDistinctOutputs(outputs.keys());
  yield* checkSecretsIgnored(outputs, existingFiles, mode);
  // Publish the Landofile after the fragment and recipe support files.
  const finalLandofile = outputs.get(TEMPLATE_LANDOFILE);
  if (finalLandofile !== undefined) {
    outputs.delete(TEMPLATE_LANDOFILE);
    outputs.set(TEMPLATE_LANDOFILE, finalLandofile);
  }
  const {
    pending,
    applied,
    messages: notes,
  } = yield* settleOutputs(outputs.values(), options.preview === true);
  messages.push(...notes);
  const rootIncludesFragment = fragments.some(
    ({ root: path, included }) => included && path === TEMPLATE_LANDOFILE,
  );
  const unchanged = [
    ...applied,
    ...[...unchangedMerges].filter((path) => !outputs.has(path)),
    ...(rootIncludesFragment && finalLandofile === undefined ? [TEMPLATE_LANDOFILE] : []),
  ];
  return {
    /** Files to write. */
    outputs: yield* Effect.forEach(pending, withAddedLines),
    /** Every planned file, with the ones the project already has. Approval binds to this list. */
    plannedOutputs: [...outputs.values()],
    unchanged,
    hasFileOutputs: pending.some(({ path }) => fileOutputs.has(path)),
    sourceFiles,
    steps,
    messages,
    fragments,
  };
});
