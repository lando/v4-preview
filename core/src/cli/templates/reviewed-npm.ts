import { decodeSourceIndex } from "@lando/engine/templates/source-index";
import { mapFailures } from "@lando/sdk/command-result";
import { TemplateManifestError, TemplateSourceError } from "@lando/sdk/errors";
import { type ReviewedNpmEvidence, readPinnedNpmPackage } from "@lando/source-acquisition/archive";
import { Effect } from "effect";
import type { AdmittedFile } from "./files";
import { admitRemoteFile, inspectRemoteFiles } from "./git-source";
import { readAdmittedFile } from "./plan";

const mismatch = (remediation: string) =>
  new TemplateSourceError({
    kind: "index-mismatch",
    message: "The package does not match the reviewed template.",
    remediation,
  });

/** The offline report contains source digests, never a plan or an approval. */
export const inspectReviewedNpm = Effect.fn("Template.inspectReviewedNpm")(function* (
  document: string,
  ref: string,
  bytes: Uint8Array,
  evidence?: ReviewedNpmEvidence,
) {
  const { files, ...identity } = yield* acquireReviewedNpm(document, ref, bytes, evidence);
  const inventory = yield* Effect.forEach(files, (file) =>
    readAdmittedFile(file).pipe(Effect.map(({ sourceFile }) => sourceFile)),
  );
  return { ...identity, files: inventory, ...(evidence ? { checkedPackument: true } : {}) };
});

export const reviewedNpmSelection = Effect.fnUntraced(function* (document: string, ref: string) {
  const index = yield* decodeSourceIndex(document);
  const selected = index.lookup(ref.startsWith("index:") ? ref.slice("index:".length) : "");
  if (
    selected.status !== "found" ||
    selected.entry.kind !== "template" ||
    selected.entry.locator.kind !== "npm"
  )
    return yield* new TemplateSourceError({
      kind: selected.status === "invalid-name" ? "index-invalid-name" : "index-missing",
      message: "Expected a reviewed npm template.",
      remediation: "Use index:<name> for a template pinned to an npm package in the supplied index.",
    });
  const { locator, runnableDigest } = selected.entry;
  return { locator, runnableDigest };
});

/** Retain only the selected package files, independently of the caller's archive and any cache. */
export const acquireReviewedNpm = Effect.fn("Template.acquireReviewedNpm")(function* (
  document: string,
  ref: string,
  bytes: Uint8Array,
  evidence?: ReviewedNpmEvidence,
) {
  const { locator, runnableDigest } = yield* reviewedNpmSelection(document, ref);
  const { files, directories } = yield* readPinnedNpmPackage(bytes, locator, evidence).pipe(
    mapFailures(() =>
      mismatch(
        "Check the original tarball, package identity, supplied metadata, archive format and integrity pin.",
      ),
    ),
  );
  const prefix = locator.subdir === undefined ? "" : `${locator.subdir}/`;
  if (locator.subdir !== undefined && !directories.has(locator.subdir))
    return yield* mismatch("Check the reviewed template subdirectory.");
  const manifest = files.get(`${prefix}template.yml`);
  if (
    !manifest ||
    manifest.length > 1024 * 1024 ||
    [...files.keys()].some((path) => path.toLowerCase() === `${prefix}template.yaml`.toLowerCase())
  ) {
    const message = "Expected a single template.yml up to 1 MiB.";
    return yield* new TemplateManifestError({
      message,
      issues: [{ path: [], message }],
      remediation: "Check the manifest in the selected template directory.",
    });
  }
  const inventory: AdmittedFile[] = [];
  const filesRoot = `${prefix}files/`;
  for (const [path, content] of files) {
    if (path.startsWith(filesRoot))
      inventory.push(
        yield* admitRemoteFile(
          path.slice(filesRoot.length),
          Effect.sync(() => content.slice()),
        ),
      );
  }
  const inspected = yield* inspectRemoteFiles(manifest, inventory);
  if (inspected.runnableDigest !== runnableDigest)
    return yield* mismatch("Check the reviewed runnable digest against the selected manifest.");
  return Object.freeze({
    ref,
    locator,
    id: inspected.source.id,
    files: Object.freeze(inspected.files.map((file) => Object.freeze(file))),
    runnableDigest,
  });
});
