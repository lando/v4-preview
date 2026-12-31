import { existsSync } from "node:fs";
import { readlink } from "node:fs/promises";
import { join, relative } from "node:path";
import { withConfigRootResolution } from "@lando/engine/config/roots";
import { landofileLayerPaths } from "@lando/landofile/layers";
import { type BatchOptions, makeManagedFileBatches } from "@lando/managed-file/batch";
import { resolveLandoRoots } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError } from "@lando/sdk/errors";
import type { ConfigTranslateDiagnostic, ConfigTranslateDocument } from "@lando/sdk/schema";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import type { DocumentSetShape } from "./app-config-translate-document-set.ts";
import type { AppConfigTranslateResult } from "./app-config-translate-output.ts";

interface WriteTranslateTargetsRequest {
  readonly appRoot: string;
  readonly preview: Extract<AppConfigTranslateResult, { readonly mode: "preview" }>;
  readonly shape: DocumentSetShape;
  readonly documents: ReadonlyArray<ConfigTranslateDocument>;
  readonly privateFileAccess: PrivateFileAccess;
  readonly transactionCheckpoint?: BatchOptions["checkpoint"];
  readonly onWriteBlocked?: (diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>) => Effect.Effect<void>;
}

export const writeTranslateTargets = Effect.fnUntraced(function* ({
  appRoot,
  preview,
  shape,
  documents,
  privateFileAccess,
  transactionCheckpoint,
  onWriteBlocked,
}: WriteTranslateTargetsRequest) {
  if (preview.target !== "lando4")
    return yield* Effect.fail(
      new ConfigTranslateError({
        message: `Target ${preview.target} is preview-only.`,
        remediation: "Use --to lando4 to write.",
      }),
    );
  const written = (receipt: {
    readonly written: readonly string[];
    readonly backups: readonly string[];
    readonly removed: readonly string[];
  }) => ({
    mode: "write" as const,
    inputPath: preview.inputPath,
    target: preview.target,
    ...receipt,
    diagnostics: preview.diagnostics,
    deletions: preview.deletions,
  });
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
  if (preview.targets.length === 0 && preview.deletions.length === 0)
    return written({ written: [], backups: [], removed: [] });
  const layers = landofileLayerPaths(appRoot);
  const writable = layers.filter((layer) => shape.writableLayerIds.includes(layer.layer));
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
  for (const path of [
    ...preview.targets.map((target) => target.path),
    ...preview.deletions.map(({ sourceId }) => join(appRoot, String(sourceId))),
  ]) {
    const target = yield* Effect.promise(() => readlink(path).catch(() => undefined));
    if (target !== undefined)
      return yield* new ConfigTranslateError({
        message: `${relative(appRoot, path)} is a link to ${target}, and conversion doesn't write through a link.`,
        remediation: `Replace ${relative(appRoot, path)} with a copy of the file it links to, then run the command again.`,
      });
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
  // A newly created layer can replace a stock PHP build. Guard absent layers
  // through both the initial commit and recovery of an interrupted batch.
  const absentLayers = preview.diagnostics.some(({ restoredPhpExtensions }) => restoredPhpExtensions)
    ? [
        ...layers.flatMap(({ yamlPath, typescriptPath }) => [yamlPath, typescriptPath]),
        join(appRoot, ".lando.recipe.yml"),
      ]
        .map((path) => relative(appRoot, path))
        .filter((path) => !expectedBefore.has(path))
    : [];
  const { env, coldConfig } = yield* CliInvocation;
  const roots = yield* withConfigRootResolution(() => resolveLandoRoots({ env, coldConfig }));
  const batches = makeManagedFileBatches({
    journalRoot: () => roots.userDataRoot,
    privateFileAccess,
    ...(transactionCheckpoint === undefined ? {} : { checkpoint: transactionCheckpoint }),
  });
  const receipt = yield* batches
    .run({
      appRoot,
      readConditions: [
        ...[...expectedBefore].map(([path, expectedBefore]) => ({ path, expectedBefore })),
        ...absentLayers.map((path) => ({ path, expectedBefore: { present: false as const } })),
      ],
      operations: [
        ...preview.targets.map((target) => ({
          kind: "write" as const,
          path: relative(appRoot, target.path),
          content: target.content,
          expectedBefore: expectedBefore.get(relative(appRoot, target.path).replaceAll("\\", "/")) ?? {
            present: false as const,
          },
        })),
        ...preview.deletions.map((deletion) => ({
          kind: "remove" as const,
          path: String(deletion.sourceId),
          expectedBefore: expectedBefore.get(String(deletion.sourceId)) ?? { present: false as const },
        })),
      ],
    })
    .pipe(
      mapFailures(
        (cause) =>
          new ConfigTranslateError({
            message: `Translation transaction ${cause.phase}/${cause.reason}: ${cause.path}`,
            cause: cause.cause,
            remediation: cause.remediation,
          }),
      ),
    );
  return written({
    written: receipt.written.map((path) => join(appRoot, path)),
    backups: receipt.backups.map((path) => join(appRoot, path)),
    removed: receipt.removed.map((path) => join(appRoot, path)),
  });
});
