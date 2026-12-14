import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { LANDOFILE_BASENAMES } from "@lando/landofile/traversal-policy";
import {
  TemplateManifestError,
  compileTemplateDeclarations,
  parseTemplateSource,
} from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import { TemplateQuestion, type TemplateRenderContext } from "@lando/sdk/schema";
import { landoTemplateEngine } from "@lando/sdk/template";
import { type SourceSession, displaySource } from "@lando/source-acquisition";
import { parseGitLocator } from "@lando/source-acquisition/locator";
import { Effect, Result, Schema } from "effect";
import { readAuxiliaryScaffoldContent } from "../../recipes/init-pipeline/files";
import { TemplateSourceError, policy } from "./files";
import { checkDistinctOutputs, renderTemplateFile } from "./plan";

const label = Schema.NonEmptyString.check(Schema.isPattern(/^[^\p{Cc}\p{Cf}]+$/u));
export const GitTemplateQuestion = Schema.Struct({
  name: Schema.String.check(
    Schema.isPattern(/^(?!__proto__$|prototype$|constructor$)[a-zA-Z][a-zA-Z0-9_]*$/u),
  ),
  type: Schema.Literal("text"),
  message: label,
  default: Schema.optionalKey(label.check(Schema.isPattern(/^(?!.*\{\{)/u))),
  flag: TemplateQuestion.fields.flag,
});
const manifestError = (issue: string, others: readonly string[] = []) =>
  new TemplateManifestError({
    message: `Invalid Git template: ${issue}`,
    issues: [issue, ...others],
    remediation:
      "Use template.yml, a nonempty files/ directory, and only text questions and a files: {} step.",
  });

const compileGitManifest = Effect.fnUntraced(function* (bytes: Uint8Array) {
  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: () => manifestError("template.yml is not UTF-8."),
  });
  const parsed = parseTemplateSource(text);
  if (Result.isFailure(parsed)) {
    const [first, ...others] = parsed.failure.issues;
    return yield* manifestError(first ?? "Expected valid template declarations.", others);
  }
  const { id, title, description, version, target, questions = [], steps = [], ...other } = parsed.success;
  if (Object.keys(other).length !== 0 || target === "existing" || !Schema.is(label)(title))
    return yield* manifestError("Expected identity fields and an optional new or either target.");
  if (
    !questions.every(Schema.is(GitTemplateQuestion)) ||
    questions.some((question) =>
      Object.keys(question).some((key) => !Object.hasOwn(GitTemplateQuestion.fields, key)),
    )
  )
    return yield* manifestError(
      "Questions must declare only a name, text type, message, and optional literal default or flag.",
    );
  if (
    steps.length > 1 ||
    steps.some(
      (step) => !("files" in step) || Object.keys(step).length !== 1 || Object.keys(step.files).length !== 0,
    )
  )
    return yield* manifestError("Expected at most one unadorned files: {} step.");
  const compiled = compileTemplateDeclarations(parsed.success, true);
  if (Result.isFailure(compiled)) {
    const [first, ...others] = compiled.failure.issues;
    return yield* manifestError(first ?? "Expected supported template declarations.", others);
  }
  return {
    id,
    title,
    description,
    version,
    ...(target === undefined ? {} : { target }),
    questions,
    steps: compiled.success.steps,
  };
});

const portable = (segment: string) =>
  /^[A-Za-z0-9._ -]+$/u.test(segment) &&
  !/[. ]$/u.test(segment) &&
  !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(segment);

const reserved = new Set<string>([
  ".git",
  ...LANDOFILE_BASENAMES.flatMap((name) => [`${name}.yml`, `${name}.yaml`, `${name}.ts`]),
]);

const outputPath = (path: string) => {
  const parts = path.toLowerCase().split("/");
  return parts.every(
    (segment, index) =>
      portable(segment) &&
      !reserved.has(segment) &&
      !(segment === "scripts" && parts[index - 1] === ".lando"),
  );
};

const readFile = (root: string, src: string) =>
  Effect.tryPromise({
    try: () => readAuxiliaryScaffoldContent({ sourceRoot: root, file: { src, dest: src } }),
    catch: () => policy("Git template source"),
  }).pipe(
    Effect.map((content) => (typeof content === "string" ? new TextEncoder().encode(content) : content)),
  );

interface TemplateFile {
  readonly path: string;
  readonly rendered: boolean;
  readonly source: string;
}

/** Walk only real directories. Every subsequent open rechecks containment from the acquisition root. */
export const inspectTemplate = Effect.fn("Template.inspect")(function* (root: string, subdir?: string) {
  const segments = subdir?.split("/") ?? [];
  let directory = root;
  for (const segment of segments) {
    if (!portable(segment)) return yield* policy("Git template subdirectory");
    directory = join(directory, segment);
    const stat = yield* Effect.tryPromise({
      try: () => lstat(directory),
      catch: () => policy("Git template subdirectory"),
    });
    if (!stat.isDirectory()) return yield* policy("Git template subdirectory");
  }
  const inventory: TemplateFile[] = [];
  const pending = [""];
  let manifest: string | undefined;
  while (pending.length) {
    const prefix = pending.pop() ?? "";
    const entries = yield* Effect.tryPromise({
      try: () => readdir(join(directory, prefix), { withFileTypes: true }),
      catch: () => policy("Git template source"),
    });
    for (const entry of entries) {
      const relative = prefix + entry.name;
      if (entry.isDirectory()) {
        pending.push(`${relative}/`);
        continue;
      }
      if (!entry.isFile()) return yield* policy("Git template source");
      const source = [...segments, relative].join("/");
      if (relative === "template.yml") manifest = source;
      if (!relative.startsWith("files/")) continue;
      const name = relative.slice("files/".length);
      const rendered = name.endsWith(".tmpl");
      const path = rendered ? name.slice(0, -".tmpl".length) : name;
      if (!outputPath(path) || name.endsWith(".mustache")) return yield* policy("Git template output");
      inventory.push({ source, path, rendered });
    }
  }
  if (manifest === undefined) return yield* manifestError("Missing template.yml.");
  const template = yield* compileGitManifest(yield* readFile(root, manifest));
  if (!inventory.length) return yield* manifestError("Expected at least one file in files/.");
  inventory.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  yield* checkDistinctOutputs(inventory.map(({ path }) => path));
  return { template, inventory };
});

export const acquireTemplate = Effect.fn("Template.acquire")(function* (
  session: SourceSession,
  locator: string,
) {
  const git = parseGitLocator(locator);
  if (!git) {
    return yield* new TemplateSourceError({
      kind: "invalid-locator",
      message: "Expected a Git template locator.",
      remediation: "Use a credential-free Git URL with an optional @ref and #subdirectory.",
    });
  }
  const { url, ref, subdir } = git;
  const snapshot = yield* session.acquireGit({ url, ...(ref === undefined ? {} : { ref }) }).pipe(
    mapFailures(
      (error) =>
        new TemplateSourceError({
          kind: error.kind,
          message: "Could not acquire the Git template.",
          remediation: "Check the repository URL, Git access, and ref, then retry.",
        }),
    ),
  );
  const source = {
    kind: "git" as const,
    url: displaySource(url),
    commit: snapshot.pin.commit,
    ...(subdir === undefined ? {} : { subdir }),
  };
  return { source, root: snapshot.root, ...(yield* inspectTemplate(snapshot.root, subdir)) };
});

export const prepareTemplateFiles = Effect.fn("Template.prepareFiles")(function* (
  root: string,
  inventory: readonly TemplateFile[],
  vars: NonNullable<TemplateRenderContext["vars"]>,
) {
  return yield* Effect.forEach(
    inventory,
    Effect.fnUntraced(function* ({ source, path, rendered }: TemplateFile) {
      const bytes = yield* readFile(root, source);
      const content = rendered
        ? yield* renderTemplateFile(landoTemplateEngine, { path, bytes }, vars).pipe(
            mapFailures((error) => manifestError(error.issues.join(" "))),
          )
        : bytes;
      return { path, content, action: rendered ? ("render" as const) : ("copy" as const) };
    }),
  );
});
