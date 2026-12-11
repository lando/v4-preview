import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { landofileLayerPaths } from "@lando/landofile/layers";
import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError } from "@lando/sdk/errors";
import type { ConfigTranslateDiagnostic, ConfigTranslateDocument } from "@lando/sdk/schema";
import { Effect } from "effect";
import { applyCheckedFileWrites } from "../../services/atomic-file-writes.ts";
import type { DocumentSetShape } from "./app-config-translate-document-set.ts";
import type { AppConfigTranslateResult } from "./app-config-translate-output.ts";

interface WriteTranslateTargetsRequest {
  readonly appRoot: string;
  readonly preview: Extract<AppConfigTranslateResult, { readonly mode: "preview" }>;
  readonly shape: DocumentSetShape;
  readonly documents: ReadonlyArray<ConfigTranslateDocument>;
  readonly onWriteBlocked?: (diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>) => Effect.Effect<void>;
}

export const writeTranslateTargets = Effect.fnUntraced(function* ({
  appRoot,
  preview,
  shape,
  documents,
  onWriteBlocked,
}: WriteTranslateTargetsRequest) {
  if (preview.target !== "lando4")
    return yield* Effect.fail(
      new ConfigTranslateError({
        message: `Target ${preview.target} is preview-only.`,
        remediation: "Use --to lando4 to write.",
      }),
    );
  const blocking = preview.diagnostics.filter(
    (diagnostic) => diagnostic.kind === "unsupported" || diagnostic.kind === "non-portable",
  );
  if (blocking.length > 0) {
    if (onWriteBlocked !== undefined) yield* onWriteBlocked(preview.diagnostics);
    return yield* Effect.fail(
      new ConfigTranslateError({
        message: `Cannot write translation: ${blocking.map((diagnostic) => `${diagnostic.kind}: ${diagnostic.message}`).join("; ")}`,
        remediation: "Resolve the reported diagnostics before using --write.",
        diagnostics: preview.diagnostics,
      }),
    );
  }
  const writable = landofileLayerPaths(appRoot).filter((layer) =>
    shape.writableLayerIds.includes(layer.layer),
  );
  if (
    preview.targets.some(
      (target) => !writable.some((layer) => layer.layer === target.layer && layer.yamlPath === target.path),
    ) ||
    preview.deletions.some(
      (deletion) => !documents.some((document) => document.sourceId === deletion.sourceId),
    )
  ) {
    return yield* Effect.fail(
      new ConfigTranslateError({
        message: "Translation targets exceed the writable document set.",
        remediation:
          "Return only declared writable Landofile layers and delete only input documents; run a full conversion without --file if other layers are needed.",
      }),
    );
  }
  if (shape.mode === "single-layer") {
    const unselected = [
      ...preview.targets
        .filter((target) => existsSync(target.path))
        .map((target) => relative(appRoot, target.path).replaceAll("\\", "/")),
      ...preview.deletions.map((deletion) => String(deletion.sourceId)),
    ].find((path) => !shape.selectedSourceIds.includes(path));
    if (unselected !== undefined)
      return yield* Effect.fail(
        new ConfigTranslateError({
          message: `Cannot modify unselected source ${unselected}.`,
          remediation: `Select it explicitly with --file ${unselected}.`,
        }),
      );
  }
  const expectedBefore = new Map(
    documents.map((document) => [
      String(document.path ?? document.sourceId),
      {
        present: true as const,
        digest: new Bun.CryptoHasher("sha256").update(document.bytes).digest("hex"),
      },
    ]),
  );
  const receipt = yield* applyCheckedFileWrites({
    appRoot,
    readConditions: [...expectedBefore].map(([path, expectedBefore]) => ({ path, expectedBefore })),
    writes: preview.targets.map((target) => {
      const rel = relative(appRoot, target.path).replaceAll("\\", "/");
      return {
        path: rel,
        content: target.content,
        expectedBefore: expectedBefore.get(rel) ?? { present: false as const },
      };
    }),
    removals: preview.deletions.map((deletion) => {
      const rel = String(deletion.sourceId);
      return {
        path: rel,
        expectedBefore: expectedBefore.get(rel) ?? { present: false as const },
      };
    }),
  }).pipe(
    mapFailures(
      (cause) =>
        new ConfigTranslateError({
          message: `Translation write failed (${cause.phase}/${cause.reason}): ${cause.path}`,
          cause: cause.cause,
          remediation: cause.remediation,
        }),
    ),
  );
  return {
    mode: "write" as const,
    inputPath: preview.inputPath,
    target: preview.target,
    written: receipt.written.map((path) => join(appRoot, path)),
    backups: receipt.backups.map((path) => join(appRoot, path)),
    removed: receipt.removed.map((path) => join(appRoot, path)),
    diagnostics: preview.diagnostics,
    deletions: preview.deletions,
  };
});
