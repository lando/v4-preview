import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { templateRunnableDigest } from "@lando/engine/templates/consent-policy";
import type { GitHostAccessApproval } from "@lando/git/transport";
import { LANDOFILE_BASENAMES } from "@lando/landofile/traversal-policy";
import { compileTemplateDeclarations, parseTemplateSource } from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import { TemplateManifestError, TemplateSourceError } from "@lando/sdk/errors";
import { TemplateQuestion, type ValidationIssue, formatValidationIssueLine } from "@lando/sdk/schema";
import { type SourceAcquisitionError, type SourceSession, displaySource } from "@lando/source-acquisition";
import { parseGitLocator } from "@lando/source-acquisition/locator";
import { Effect, Result, Schema } from "effect";
import { readAuxiliaryScaffoldContent } from "../../recipes/init-pipeline/files";
import { type AdmittedFile, type RemoteTemplate, policy } from "./files";
import { checkDistinctOutputs } from "./plan";

const label = Schema.NonEmptyString.check(Schema.isPattern(/^[^\p{Cc}\p{Cf}]+$/u));
const RemoteTemplateQuestion = Schema.Struct({
  name: Schema.String.check(
    Schema.isPattern(/^(?!__proto__$|prototype$|constructor$)[a-zA-Z][a-zA-Z0-9_]*$/u),
  ),
  type: Schema.Literal("text"),
  message: label,
  default: Schema.optionalKey(label.check(Schema.isPattern(/^(?!.*\{\{)/u))),
  flag: TemplateQuestion.fields.flag,
});
const manifestError = (issue: string, issues: readonly ValidationIssue[] = [{ path: [], message: issue }]) =>
  new TemplateManifestError({
    message: `Invalid remote template: ${issue}`,
    issues,
    remediation:
      "Use template.yml, a nonempty files/ directory, and only text questions and a files: {} step.",
  });

const compileRemoteManifest = Effect.fnUntraced(function* (bytes: Uint8Array) {
  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: () => manifestError("template.yml is not UTF-8."),
  });
  const parsed = parseTemplateSource(text);
  if (Result.isFailure(parsed)) {
    const [first] = parsed.failure.issues;
    return yield* first === undefined
      ? manifestError("Expected valid template declarations.")
      : manifestError(formatValidationIssueLine(first), parsed.failure.issues);
  }
  const { id, title, description, version, target, questions = [], steps = [], ...other } = parsed.success;
  if (other.addTo !== undefined)
    return yield* manifestError("addTo is available only in bundled and local templates.", [
      { path: ["addTo"], message: "addTo is available only in bundled and local templates." },
    ]);
  if (Object.keys(other).length !== 0 || !Schema.is(label)(title))
    return yield* manifestError("Expected identity fields and an optional target.");
  if (
    !questions.every(Schema.is(RemoteTemplateQuestion)) ||
    questions.some((question) =>
      Object.keys(question).some((key) => !Object.hasOwn(RemoteTemplateQuestion.fields, key)),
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
    const [first] = compiled.failure.issues;
    return yield* first === undefined
      ? manifestError("Expected supported template declarations.")
      : manifestError(formatValidationIssueLine(first), compiled.failure.issues);
  }
  // Stored approvals and reviewed-index pins hash this projection; never hash the compile result.
  const projection = {
    id,
    title,
    description,
    version,
    ...(target === undefined ? {} : { target }),
    questions,
    steps: compiled.success.steps,
  };
  return { source: compiled.success, runnableDigest: templateRunnableDigest(projection) };
});

const portable = (segment: string) =>
  /^[A-Za-z0-9._ -]+$/u.test(segment) &&
  !/[. ]$/u.test(segment) &&
  !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(segment);

const reserved = new Set<string>([
  ".git",
  ".lando.lock.yml",
  ".lando.stop",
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
  const inventory: AdmittedFile[] = [];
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
      inventory.push(yield* admitRemoteFile(relative.slice("files/".length), readFile(root, source)));
    }
  }
  if (manifest === undefined) return yield* manifestError("Missing template.yml.");
  return yield* inspectRemoteFiles(yield* readFile(root, manifest), inventory);
});

export const admitRemoteFile = Effect.fnUntraced(function* (name: string, read: AdmittedFile["read"]) {
  const rendered = name.endsWith(".tmpl");
  const path = rendered ? name.slice(0, -".tmpl".length) : name;
  if (!outputPath(path) || name.endsWith(".mustache")) return yield* policy("Remote template output");
  return { path, rendered, read };
});

export const inspectRemoteFiles = Effect.fnUntraced(function* (
  manifest: Uint8Array,
  inventory: AdmittedFile[],
) {
  const { source, runnableDigest } = yield* compileRemoteManifest(manifest);
  if (!inventory.length) return yield* manifestError("Expected at least one file in files/.");
  inventory.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  yield* checkDistinctOutputs(inventory.map(({ path }) => path));
  return {
    source,
    files: inventory,
    renderError: (error: TemplateManifestError) =>
      manifestError(error.issues.map((issue) => issue.message).join(" "), error.issues),
    runnableDigest,
  };
});

export const templateSourceFailure = (error: SourceAcquisitionError): TemplateSourceError => {
  let kind: TemplateSourceError["kind"];
  switch (error.kind) {
    case "invalid-locator":
    case "missing-executable":
    case "not-found":
    case "version-not-found":
    case "auth":
    case "fetch-failed":
    case "integrity-mismatch":
    case "offline-miss":
    case "cache":
      kind = error.kind;
      break;
    case "integrity-missing":
    case "checksum-mismatch":
      kind = "integrity-mismatch";
      break;
    case "extract-failed":
      kind = "fetch-failed";
      break;
    default:
      kind = error.kind satisfies never;
  }
  return new TemplateSourceError({
    kind,
    message: "Could not acquire the Git template.",
    remediation: displaySource(error.remediation),
    ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
  });
};

export const acquireGitTemplate = Effect.fn("Template.acquireGit")(function* (
  session: SourceSession,
  locator: string,
  authorizeHostAccess?: GitHostAccessApproval,
): Effect.fn.Return<RemoteTemplate, Effect.Error<ReturnType<typeof inspectTemplate>> | TemplateSourceError> {
  const git = parseGitLocator(locator);
  if (!git) {
    return yield* new TemplateSourceError({
      kind: "invalid-locator",
      message: "Expected a Git template locator.",
      remediation: "Use a credential-free Git URL with an optional @ref and #subdirectory.",
    });
  }
  const { url, ref, subdir } = git;
  const snapshot = yield* session
    .acquireGit(
      { url, ...(ref === undefined ? {} : { ref }) },
      authorizeHostAccess === undefined ? {} : { authorizeHostAccess },
    )
    .pipe(mapFailures(templateSourceFailure));
  return {
    kind: "remote",
    provenance: {
      kind: "git",
      url: displaySource(url),
      commit: snapshot.pin.commit,
      ...(subdir === undefined ? {} : { subdir }),
    },
    ...(yield* inspectTemplate(snapshot.root, subdir)),
  };
});
