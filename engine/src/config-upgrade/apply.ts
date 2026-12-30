import { presentLandofileLayers } from "@lando/landofile/layers";
import { mapFailures } from "@lando/sdk/command-result";
import { canonicalJson } from "@lando/sdk/digest";
import {
  ConfigUpgradeShadowError,
  LandofileWriteValidationError,
  NotImplementedError,
} from "@lando/sdk/errors";
import type { ConfigUpgrade, ConfigUpgradeChange, ValidationIssuePath } from "@lando/sdk/schema";
import { formatValidationIssuePath } from "@lando/sdk/schema";
import { LandofileService } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { type AppConfigTarget, appConfigTarget } from "../config-write/app-config-file.ts";
import { persistMutation, resolveDocumentEffect, validateWrite } from "../config-write/document.ts";
import { getAtPath, setAtPath, unsetAtPath } from "../config-write/dot-path.ts";
import { mutateConfig } from "../config-write/mutation.ts";
import { prepareConfigEdit } from "../config-write/prepare-edit.ts";
import { parseConfigPath } from "../config-write/selector.ts";
import { variantTarget } from "../config-write/variant-target.ts";
import { writeValidationErrorFromIssues } from "../config-write/write-core.ts";
import { loadUserLandofileAt } from "../landofile/app-resolution.ts";
import { appConfigDocument, appConfigStore } from "../operations/app-config-write-document.ts";
import { yamlSnippetForServiceChanges } from "./snippet.ts";

const sameJson = (left: unknown, right: unknown): boolean => canonicalJson(left) === canonicalJson(right);

const relativeSegments = (path: string): readonly string[] =>
  path.split(".").filter((segment) => segment.length > 0);

const serviceSelector = (service: string, path: string): string =>
  ["services", service, ...relativeSegments(path)].join(".");

const parsePath = (key: string, file: string) => Effect.fromResult(parseConfigPath(key, file, "set"));

const snippetFor = (upgrade: ConfigUpgrade, services: ReadonlyArray<string>): string =>
  yamlSnippetForServiceChanges(
    services.map((name) => ({
      name,
      changes: upgrade.changes.map((change) => ({
        path: change.path,
        op: change.op,
        ...(change.value === undefined ? {} : { value: change.value }),
      })),
    })),
  );

const withSnippet = (error: NotImplementedError | LandofileWriteValidationError, snippet: string) => {
  const remediation = `${error.remediation}\n\nAdd this YAML by hand:\n${snippet}`;
  if (error instanceof NotImplementedError) {
    return new NotImplementedError({
      message: error.message,
      commandId: error.commandId,
      remediation,
    });
  }
  return new LandofileWriteValidationError({
    message: error.message,
    file: error.file,
    ...(error.path === undefined ? {} : { path: error.path }),
    issues: error.issues,
    remediation,
  });
};

const applyChange = (
  tree: Record<string, unknown>,
  path: ValidationIssuePath,
  change: ConfigUpgradeChange,
  effective: unknown,
): { readonly next: Record<string, unknown>; readonly skip: boolean } => {
  const current = getAtPath(tree, path);
  if (change.op === "unset") {
    if (effective === undefined) return { next: tree, skip: true };
    if (change.value !== undefined && !sameJson(effective, change.value)) return { next: tree, skip: true };
    if (current === undefined) return { next: tree, skip: true };
    return { next: unsetAtPath(tree, path).next as Record<string, unknown>, skip: false };
  }
  if (change.op === "append") {
    const list = Array.isArray(effective) ? effective : effective === undefined ? [] : undefined;
    if (list === undefined) return { next: tree, skip: true };
    if (list.some((item) => sameJson(item, change.value))) return { next: tree, skip: true };
    const written = Array.isArray(current) ? current : list;
    if (written.some((item) => sameJson(item, change.value))) return { next: tree, skip: true };
    return {
      next: setAtPath(tree, path, [...written, change.value]) as Record<string, unknown>,
      skip: false,
    };
  }
  if (effective !== undefined) return { next: tree, skip: true };
  if (current !== undefined) return { next: tree, skip: true };
  return { next: setAtPath(tree, path, change.value) as Record<string, unknown>, skip: false };
};

const shadowingLayer = Effect.fnUntraced(function* (
  root: string,
  target: AppConfigTarget,
  path: ValidationIssuePath,
  syntax: ReturnType<typeof appConfigDocument>["syntax"],
) {
  const layers = yield* presentLandofileLayers(root);
  for (const layer of layers) {
    if (layer.order <= (target.layer === "local" ? 4 : 3)) continue;
    const text = yield* Effect.promise(() => Bun.file(layer.filePath).text()).pipe(
      Effect.catch(() => Effect.succeed("")),
    );
    if (text.length === 0) continue;
    const parsed = yield* Effect.result(resolveDocumentEffect(syntax.parse(text)));
    if (Result.isFailure(parsed)) continue;
    if (getAtPath(parsed.success, path) !== undefined) return layer.filePath;
  }
  return undefined;
});

export const applyConfigUpgradeEdits = Effect.fn("ConfigUpgrade.applyEdits")(function* (input: {
  readonly root: string;
  readonly upgrade: ConfigUpgrade;
  readonly services: ReadonlyArray<string>;
  readonly dryRun: boolean;
  readonly local: boolean;
}) {
  const target = appConfigTarget(input.root, input.local ? "local" : "canonical");
  const snippet = snippetFor(input.upgrade, input.services);
  if (input.services.length === 0) {
    return { changed: false, dryRun: input.dryRun, file: target.file, affectedPaths: [], snippet };
  }
  const store = appConfigStore(target, "set");
  const snippetOrPass = (error: unknown) =>
    error instanceof NotImplementedError || error instanceof LandofileWriteValidationError
      ? withSnippet(error, snippet)
      : error;
  const outcome = yield* mutateConfig(store, { verb: "set", dryRun: input.dryRun }, (attempt) =>
    Effect.gen(function* () {
      const document = appConfigDocument(target, attempt, { verb: "set" });
      const source = yield* mapFailures(document.readText, snippetOrPass);
      const tree = yield* mapFailures(resolveDocumentEffect(document.syntax.parse(source)), snippetOrPass);
      const landofile = (yield* loadUserLandofileAt(yield* LandofileService, input.root)).document;
      let text = source;
      let next = tree;
      const affected: ValidationIssuePath[] = [];
      for (const service of input.services) {
        for (const change of input.upgrade.changes) {
          const key = serviceSelector(service, change.path);
          const requested = yield* parsePath(key, target.file);
          const selection = yield* variantTarget(next, requested, {
            key,
            file: target.file,
            source: text,
          });
          const selectedKey = selection.key;
          const selectedPath = yield* parsePath(selectedKey, target.file);
          const shadow = yield* shadowingLayer(input.root, target, selectedPath, document.syntax);
          const current = getAtPath(next, selectedPath);
          const effective = getAtPath(landofile, requested);
          const fillFrom = shadow !== undefined ? current : effective;
          const applied = applyChange(next, selectedPath, change, fillFrom);
          if (applied.skip) continue;
          if (shadow !== undefined) {
            return yield* Effect.fail(
              new ConfigUpgradeShadowError({
                message: `A higher Landofile layer at ${shadow} would hide this change.`,
                id: input.upgrade.id,
                path: selectedKey,
                file: target.file,
                shadowFile: shadow,
                remediation: `Apply the upgrade with a write to ${shadow}, or remove the overlapping key from that file first.`,
              }),
            );
          }
          const prepared = yield* mapFailures(
            prepareConfigEdit({
              ...document,
              path: selectedPath,
              source: text,
              tree: next,
              next: applied.next,
              key: selectedKey,
              operation: change.op === "unset" ? "unset" : "set",
            }),
            snippetOrPass,
          );
          text = prepared;
          next = applied.next;
          affected.push(selectedPath);
        }
      }
      const evaluated = yield* validateWrite(
        { ...document, dryRun: input.dryRun },
        {
          original: { text: source, tree },
          candidate: { text, tree: next },
          paths: affected,
        },
      );
      if (evaluated.blocking.length > 0) {
        return yield* Effect.fail(
          writeValidationErrorFromIssues({
            file: target.file,
            issues: evaluated.blocking,
            remediation: "Fix the reported issue(s), then retry. The file was left unchanged.",
          }),
        );
      }
      const changed = text !== source;
      yield* persistMutation(document, {
        text,
        shouldWrite: changed && !input.dryRun,
        decoded: evaluated.decoded,
        remainingIssues: evaluated.remainingIssues,
        warnings: evaluated.warnings,
        omitted: evaluated.omitted,
      });
      return {
        changed,
        dryRun: input.dryRun,
        file: target.file,
        affectedPaths: affected.map(formatValidationIssuePath),
        snippet,
      };
    }),
  ).pipe(mapFailures(snippetOrPass));
  return outcome;
});
