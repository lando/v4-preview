import { join } from "node:path";
import { landofileRuntimeInputs } from "@lando/engine/composition";
import { buildTemplateEngineRegistry } from "@lando/landofile/template-render";
import { type TemplateScopes, evaluate, invalidManifest } from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import type { TemplateRenderContext } from "@lando/sdk/schema";
import type { TemplateEngine } from "@lando/sdk/template";
import { Effect } from "effect";
import { matchingSuffix } from "../../recipes/support-files";
import { type Output, checkOutput, conflict, inventory, type loadTemplate, policy, readBytes } from "./files";
import { mergeContent } from "./merges";
import { enabled } from "./questions";

const utf8 = (content: Uint8Array) =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content),
    catch: () => invalidManifest("Expected UTF-8 text for rendering or merging."),
  });

export const renderTemplateFile = Effect.fnUntraced(function* (
  engine: TemplateEngine,
  file: { readonly path: string; readonly bytes: Uint8Array },
  vars: NonNullable<TemplateRenderContext["vars"]>,
) {
  const { path, bytes } = file;
  const compiled = yield* engine
    .compile({ id: path, source: yield* utf8(bytes) })
    .pipe(mapFailures(() => invalidManifest(`Cannot compile ${path}.`)));
  const rendered = yield* engine
    .render(compiled, { scope: "template", bootstrapLevel: "plugins", env: {}, vars })
    .pipe(mapFailures(() => invalidManifest(`Cannot render ${path}. Check referenced names.`)));
  return new TextEncoder().encode(rendered);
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

export const planFiles = Effect.fn("Template.planFiles")(function* (
  template: Effect.Success<ReturnType<typeof loadTemplate>>,
  scopes: TemplateScopes,
  verifyOutput: typeof checkOutput = checkOutput,
) {
  const { source } = template;
  const parent = template.kind === "local" ? template.parent : undefined;
  const engines = buildTemplateEngineRegistry(landofileRuntimeInputs().templates.modules);
  const outputs = new Map<string, Output>();
  const steps = [];
  const messages: string[] = [];
  const rules = yield* Effect.try({
    try: () => source.rules.map((rule) => ({ ...rule, glob: new Bun.Glob(rule.match) })),
    catch: () => invalidManifest("Invalid file rule glob."),
  });
  for (const [index, step] of source.steps.entries()) {
    const active = yield* enabled(step.when, scopes);
    steps.push({
      id: step.id ?? String(index + 1),
      kind: "files" in step ? ("files" as const) : ("message" as const),
      active,
    });
    if (!active) continue;
    if ("message" in step) {
      const message = yield* evaluate(step.message, scopes);
      if (typeof message !== "string") return yield* Effect.fail(invalidManifest("Expected message text."));
      messages.push(message);
      continue;
    }
    const directory = step.files.directory;
    const inherited = parent && index < parent.source.steps.length;
    const origin = inherited ? parent : template;
    const stepRules = !parent || inherited ? rules : [];
    let paths: readonly string[];
    if (origin.kind === "local") {
      paths = yield* inventory(origin.root, directory, source.assignments.includes(index));
    } else {
      const entries = origin.directories.get(directory);
      if (entries === undefined) return yield* Effect.fail(policy(directory));
      paths = [...entries.keys()];
    }
    for (const file of paths) {
      const matches = stepRules.filter((rule) => rule.glob.match(file));
      const when = matches.findLast((rule) => rule.when !== undefined)?.when;
      const replace = matches.findLast((rule) => rule.replace !== undefined)?.replace;
      const render = matches.findLast((rule) => rule.render !== undefined)?.render;
      if (!(yield* enabled(when, scopes))) continue;
      const suffix = render === false ? undefined : matchingSuffix(file, engines);
      const engine = typeof render === "string" ? engines.get(render) : suffix?.engine;
      if (
        (typeof render === "string" && !engine) ||
        engine?.capabilities.unsafe ||
        (engine && !engine.capabilities.wholeFile)
      )
        return yield* Effect.fail(invalidManifest("Expected a safe whole-file template engine."));
      const path = yield* outputPath(suffix ? file.slice(0, -suffix.suffix.length) : file, scopes);
      if (path === undefined) continue;
      const previous = outputs.get(path);
      if (previous && !replace) return yield* Effect.fail(conflict(path));
      yield* verifyOutput(scopes.destination.path, path);
      let bytes: Uint8Array;
      if (origin.kind === "local") {
        bytes = yield* readBytes(join(origin.root, directory, file));
      } else {
        const stored = origin.directories.get(directory)?.get(file);
        if (stored === undefined) return yield* Effect.fail(policy(file));
        bytes = Buffer.from(stored, "base64");
      }
      const content = engine
        ? yield* renderTemplateFile(engine, { path: file, bytes }, { ...scopes })
        : bytes;
      outputs.set(path, {
        path,
        content,
        action: engine ? "render" : "copy",
        replaced: previous !== undefined,
      });
    }
    for (const [i, merge] of source.merges.entries()) {
      if (source.assignments[i] !== index) continue;
      const path = yield* outputPath(merge.path, scopes);
      if (path === undefined) continue;
      yield* verifyOutput(scopes.destination.path, path);
      const bytes = outputs.get(path)?.content;
      const text = bytes ? yield* utf8(bytes) : undefined;
      const result = yield* mergeContent({ ...merge, path }, text, `${source.id}:${scopes.instance}`);
      outputs.set(path, {
        path,
        content: new TextEncoder().encode(result),
        action: "merge",
      });
    }
  }
  yield* checkDistinctOutputs(outputs.keys());
  return { outputs: [...outputs.values()], steps, messages };
});
