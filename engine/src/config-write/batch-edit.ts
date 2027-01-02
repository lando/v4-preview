import { mapFailures } from "@lando/sdk/command-result";
import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { isPlainRecord } from "@lando/sdk/landofile";
import { type ValidationIssuePath, validationIssue } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import type { DocumentSyntax } from "./document.ts";
import { getAtPath } from "./dot-path.ts";
import { prepareConfigEdit } from "./prepare-edit.ts";
import { selectedEntryRefusal } from "./selected-entry.ts";
import { parseConfigPath, resolveSetPath } from "./selector.ts";
import { variantTarget } from "./variant-target.ts";
import { type ConfigWriteAdvice, documentSizeRemediation } from "./write-advice.ts";
import { projectSetModes, writeIntent, writePathRefusal } from "./write-intent.ts";
import { readEditDocument } from "./yaml-locate.ts";

interface BatchInput<E, R> extends ConfigWriteAdvice {
  readonly source: string;
  readonly tree: Record<string, unknown>;
  readonly syntax: DocumentSyntax<E, R>;
  readonly entries: readonly { readonly key: string; readonly value: unknown; readonly raw?: string }[];
}

const refusal = (file: string, index: number, message: string) =>
  new LandofileWriteValidationError({
    file,
    message,
    issues: [validationIssue(["entry", index], message)],
    remediation: "Correct the indicated batch entry and retry. The file was left unchanged.",
  });

const batchEditFailure = (
  error: LandofileWriteValidationError,
  fallback: () => LandofileWriteValidationError,
  stage: "projection" | "splice",
) => {
  if (!error.issues.some(({ reason }) => reason === "document-too-large")) return fallback();
  const message = "The YAML used for this edit exceeds the document size limit.";
  const smallerValue = stage === "projection" ? " You can also retry with a smaller value." : "";
  return new LandofileWriteValidationError({
    file: error.file,
    message,
    issues: [{ path: [], reason: "document-too-large", message }],
    remediation: `${documentSizeRemediation}${smallerValue} The file was left unchanged.`,
  });
};

const overlaps = (left: ValidationIssuePath, right: ValidationIssuePath) => {
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
};

// An anchor can introduce many effective paths. Compare by segment instead of
// checking every alias against every other alias. A null leaf owns its subtree.
type ClaimedPaths = Map<string | number, ClaimedPaths | null>;

const reserve = (root: ClaimedPaths, path: ValidationIssuePath) => {
  let node = root;
  for (const [index, segment] of path.entries()) {
    const child = node.get(segment);
    if (child === null) return false;
    if (index === path.length - 1) {
      if (child !== undefined) return false;
      node.set(segment, null);
    } else {
      const next: ClaimedPaths = child ?? new Map();
      if (child === undefined) node.set(segment, next);
      node = next;
    }
  }
  return true;
};

/** Freeze selectors and effective YAML writes before an override can hide an anchor's fan-out. */
const planBatch = Effect.fnUntraced(function* <E, R>(input: BatchInput<E, R>) {
  const { file, source, tree, syntax } = input;
  const policy = syntax.policy;
  const document = readEditDocument(source, policy);
  if (Result.isFailure(document))
    return yield* refusal(file, 0, "The original YAML cannot be edited safely.");
  const claimed: ClaimedPaths = new Map();
  const plan = [];
  for (const [index, { key, value, raw }] of input.entries.entries()) {
    const invalid = () => refusal(file, index, "The batch selector cannot address a writable setting.");
    const requested = parseConfigPath(key, file);
    if (Result.isFailure(requested) || requested.success.length > document.success.limits.maxDepth)
      return yield* invalid();
    const selection = yield* variantTarget(tree, requested.success, { file, key, source }).pipe(
      mapFailures(invalid),
    );
    const resolved = resolveSetPath(tree, selection.key, file);
    if (Result.isFailure(resolved)) return yield* invalid();
    const { path } = resolved.success;
    if (
      path.some(
        (segment, i) => typeof segment === "number" && getAtPath(tree, path.slice(0, i + 1)) === undefined,
      )
    )
      return yield* refusal(file, index, "A batch can only address existing list entries.");
    const location = { file, key, policy, path };
    const edit = {
      operation: "set" as const,
      value: projectSetModes(document, { ...location, tree }, raw ?? "", value),
    };
    const intent = writeIntent(document, { ...location, tree }, edit);
    if (Result.isFailure(intent)) return yield* batchEditFailure(intent.failure, invalid, "projection");
    if (selectedEntryRefusal(resolved.success, { ...edit, next: intent.success.next }, location))
      return yield* invalid();

    // Always reserve the explicit target, even if unchanged. A new shared parent
    // is not itself a collision between edits of two different missing children.
    const claims = [path, ...intent.success.paths.filter((other) => !overlaps(path, other))];
    if (writePathRefusal(claims, location)) return yield* invalid();
    if (claims.some((claim) => !reserve(claimed, claim)))
      return yield* refusal(
        file,
        index,
        "Batch entries overlap after resolving selectors or YAML references.",
      );
    plan.push({ location, edit });
  }
  return { plan, document };
});

export const prepareBatchEdit = Effect.fnUntraced(function* <E, R>(input: BatchInput<E, R>) {
  const { plan, document: original } = yield* planBatch(input);
  let document: ReturnType<typeof readEditDocument> = original;
  let { source: text, tree } = input;
  const paths: ValidationIssuePath[] = [];
  const changedIndexes: number[] = [];
  for (const [index, { location, edit }] of plan.entries()) {
    const invalid = () => refusal(input.file, index, "The batch edit cannot preserve the authored YAML.");

    const intent = writeIntent(document, { ...location, tree }, edit);
    if (Result.isFailure(intent)) return yield* batchEditFailure(intent.failure, invalid, "projection");
    const { changed, definition, next } = intent.success;
    if (!changed) continue;
    if (!isPlainRecord(next)) return yield* invalid();
    text = yield* prepareConfigEdit({
      ...input,
      ...location,
      source: text,
      tree,
      next,
      definition,
      document,
      operation: "set",
    }).pipe(mapFailures((error) => batchEditFailure(error, invalid, "splice")));
    tree = next;
    if (index + 1 < plan.length) document = readEditDocument(text, location.policy);
    for (const path of intent.success.paths) paths.push(path);
    changedIndexes.push(index);
  }
  return { text, tree, paths, targets: plan.map(({ location }) => location.path), changedIndexes };
});
