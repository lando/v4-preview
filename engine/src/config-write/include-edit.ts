import { basename, dirname, posix, resolve } from "node:path";
import { classify } from "@lando/landofile/include-source";
import { parseLandofile } from "@lando/landofile/parser";
import { detectTemplateDirective } from "@lando/landofile/template-render";
import { containsExpressionOpener } from "@lando/sdk/expressions";
import { isLandofileOverride, isMergeDirective, isPlainRecord } from "@lando/sdk/landofile";
import {
  IncludeEntry,
  type ValidationIssue,
  type ValidationIssuePath,
  validationIssue,
  validationIssuesFromSchemaIssue,
} from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { prepareConfigEdit } from "./prepare-edit.ts";
import { writeValidationErrorFromIssues } from "./write-core.ts";
import { scanYamlLines } from "./yaml-lines.ts";
import { locateYamlEdit } from "./yaml-locate.ts";

const decodeIncludeList = Schema.decodeUnknownResult(Schema.Array(IncludeEntry));
const configCommand = "lando app:config";
const windowsDevice = /^(?:con(?:in\$|out\$)?|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu;

const isRelativeYamlPath = (path: string): boolean =>
  path.trim() === path &&
  !path.startsWith("/") &&
  !path.startsWith("git@") &&
  !/[<>:"\\|?*\p{Cc}]|\{\{|\$\{/u.test(path) &&
  path.split("/").every((part) => part === "." || (!/[. ]$/u.test(part) && !windowsDevice.test(part))) &&
  /\.ya?ml$/iu.test(path);

const overrideValue = (value: unknown): unknown => (isLandofileOverride(value) ? value.value : value);

/** Prepare a root source edit. The caller owns candidate validation and publication. */
export const prepareLocalInclude = Effect.fnUntraced(function* (input: {
  readonly file: string;
  readonly source: string;
  readonly includePath: string;
}) {
  const { file, source, includePath } = input;
  const key = "includes";
  const fail = (issues: readonly ValidationIssue[], remediation?: string) =>
    Effect.fail(
      writeValidationErrorFromIssues({
        file,
        path: key,
        issues,
        ...(remediation === undefined ? {} : { remediation }),
      }),
    );
  const editManually = (path: ValidationIssuePath, reason: string) =>
    fail([validationIssue(path, reason)], `Use \`${configCommand} edit\` or edit the file by hand.`);
  const normalized = posix.normalize(includePath);
  if (!isRelativeYamlPath(includePath) || normalized.toLowerCase() === basename(file).toLowerCase())
    return yield* fail([validationIssue([key], "Use a literal, project-relative YAML fragment path.")]);

  const rootForm = file.toLowerCase().endsWith(".ts")
    ? "typescript"
    : detectTemplateDirective(source) === undefined
      ? undefined
      : "template";
  if (rootForm !== undefined) return { kind: "manual" as const, rootForm, rootPath: file, includePath };

  const parse = (content: string) =>
    parseLandofile({ file, content, cwd: dirname(file) }).pipe(
      Effect.flatMap((tree) =>
        isPlainRecord(tree)
          ? Effect.succeed(tree)
          : fail([validationIssue([], "Expected a Landofile mapping.")]),
      ),
    );
  const tree = yield* parse(source);
  const includes = Object.hasOwn(tree, key) ? tree[key] : [];
  if (isMergeDirective(includes))
    return yield* editManually([key], "Cannot append to a list with an !override or !reset directive.");
  if (!Array.isArray(includes))
    return yield* fail([validationIssue([key], "Expected an array of includes.")]);
  const decoded = decodeIncludeList(includes, { onExcessProperty: "error", errors: "all" });
  if (Result.isFailure(decoded))
    return yield* fail(
      validationIssuesFromSchemaIssue(decoded.failure.issue).map((issue) => ({
        ...issue,
        path: [key, ...issue.path],
      })),
    );

  // Lexical equivalence: the loader resolves a local source against the declaring file's directory.
  const root = dirname(file);
  const target = resolve(root, includePath);
  const matches = (value: unknown): boolean =>
    typeof value === "string" &&
    !containsExpressionOpener(value) &&
    classify(value) === "local" &&
    resolve(root, value) === target;
  let duplicate = false;
  for (const [index, entry] of decoded.success.entries()) {
    if (!matches(typeof entry === "string" ? entry : entry.source)) continue;
    if (typeof entry !== "string") {
      if (entry.kind !== undefined && entry.kind !== "landofile")
        return yield* editManually(
          [key, index, "kind"],
          "This fragment path already uses a different include kind.",
        );
      if (entry.when !== undefined && entry.when !== true)
        return yield* editManually(
          [key, index, "when"],
          "This fragment path already has an include condition.",
        );
      if (Object.keys(entry).some((field) => field !== "source" && field !== "kind" && field !== "when"))
        return yield* editManually([key, index], "This fragment path already has different include options.");
    }
    duplicate = true;
  }
  const compose = overrideValue(tree.include);
  if (Array.isArray(compose)) {
    const index = compose.findIndex(matches);
    if (index !== -1)
      return yield* editManually(["include", index], "This fragment path already has a Compose include.");
  }
  const tooling = overrideValue(tree.toolingIncludes);
  if (isPlainRecord(tooling)) {
    for (const [namespace, entry] of Object.entries(tooling)) {
      const value = overrideValue(entry);
      if (isPlainRecord(value) && matches(overrideValue(value.file)))
        return yield* editManually(
          ["toolingIncludes", namespace, "file"],
          "This fragment path already has a tooling include.",
        );
    }
  }
  if (duplicate) {
    // Parsing resolves aliases and merges. Confirm the editor can locate the authored list.
    const located = Result.flatMap(scanYamlLines(source), (lines) => locateYamlEdit(lines, [key]));
    if (Result.isFailure(located)) return yield* editManually([key], located.failure.message);
    return { kind: "duplicate" as const };
  }

  const content = yield* prepareConfigEdit({
    file,
    key,
    path: [key, includes.length],
    source,
    tree,
    next: { ...tree, [key]: [...includes, includePath] },
    configCommand,
    parse,
    operation: "set",
  });
  return { kind: "inserted" as const, content };
});
