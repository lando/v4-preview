import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { LANDOFILE_BASENAMES } from "@lando/landofile/traversal-policy";
import { compileTemplateSource, manifestError, renderTemplateFile } from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import type { TemplateRenderContext } from "@lando/sdk/schema";
import { type SourceSession, displaySource } from "@lando/source-acquisition";
import { parseGitLocator } from "@lando/source-acquisition/locator";
import { Effect, Schema } from "effect";
import { readAuxiliaryScaffoldContent } from "../recipes/init-pipeline/files";

export class TemplateSourceError extends Schema.TaggedError<TemplateSourceError>()("TemplateSourceError", {
  kind: Schema.String,
  message: Schema.String,
  remediation: Schema.NonEmptyString,
}) {}

export class TemplatePolicyError extends Schema.TaggedError<TemplatePolicyError>()("TemplatePolicyError", {
  message: Schema.String,
  remediation: Schema.NonEmptyString,
}) {}

export class TemplateConflictError extends Schema.TaggedError<TemplateConflictError>()(
  "TemplateConflictError",
  {
    path: Schema.String,
    message: Schema.String,
    remediation: Schema.NonEmptyString,
  },
) {}

const policyError = () =>
  new TemplatePolicyError({
    message: "The template contains a link, unsafe path or unsupported file.",
    remediation:
      "Use regular files with literal portable paths, outside .git and .lando/scripts, and no Landofiles.",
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
    catch: () => policyError(),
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
    if (!portable(segment)) return yield* policyError();
    directory = join(directory, segment);
    const stat = yield* Effect.tryPromise({ try: () => lstat(directory), catch: () => policyError() });
    if (!stat.isDirectory()) return yield* policyError();
  }
  const inventory: TemplateFile[] = [];
  const pending = [""];
  let manifest: string | undefined;
  while (pending.length) {
    const prefix = pending.pop() ?? "";
    const entries = yield* Effect.tryPromise({
      try: () => readdir(join(directory, prefix), { withFileTypes: true }),
      catch: () => policyError(),
    });
    for (const entry of entries) {
      const relative = prefix + entry.name;
      if (entry.isDirectory()) {
        pending.push(`${relative}/`);
        continue;
      }
      if (!entry.isFile()) return yield* policyError();
      const source = [...segments, relative].join("/");
      if (relative === "template.yml") manifest = source;
      if (!relative.startsWith("files/")) continue;
      const name = relative.slice("files/".length);
      const rendered = name.endsWith(".tmpl");
      const path = rendered ? name.slice(0, -".tmpl".length) : name;
      if (!outputPath(path) || name.endsWith(".mustache")) return yield* policyError();
      inventory.push({ source, path, rendered });
    }
  }
  if (manifest === undefined) return yield* manifestError("Missing template.yml.");
  const template = yield* compileTemplateSource(yield* readFile(root, manifest));
  if (!inventory.length) return yield* manifestError("Expected at least one file in files/.");
  inventory.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const paths = new Set<string>();
  const parents = new Set<string>();
  for (const { path } of inventory) {
    const key = path.toLowerCase();
    const parts = key.split("/");
    const ancestors = parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
    if (paths.has(key) || parents.has(key) || ancestors.some((ancestor) => paths.has(ancestor)))
      return yield* new TemplateConflictError({
        path,
        message: `Conflicting template outputs at ${path}.`,
        remediation: "Choose distinct output paths after removing .tmpl suffixes.",
      });
    paths.add(key);
    for (const ancestor of ancestors) parents.add(ancestor);
  }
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
      const content = rendered ? yield* renderTemplateFile(path, bytes, vars) : bytes;
      return { path, content, rendered, digest: sha256Hex(content), byteLength: content.byteLength };
    }),
  );
});
