#!/usr/bin/env bun
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { SOURCE_INDEX_MAX_BYTES } from "@lando/engine/templates/source-index";
import { Effect } from "effect";
import { inspectReviewedNpm } from "../core/src/cli/templates/reviewed-npm.ts";

const readInput = async (path: string, limit: number) => {
  await using file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const stat = await file.stat();
  if (!stat.isFile() || stat.size > limit) throw new Error("Invalid input");
  const bytes = Buffer.alloc(stat.size);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
    if (!bytesRead) throw new Error("Incomplete input");
    offset += bytesRead;
  }
  const after = await file.stat();
  if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs || after.mtimeMs !== stat.mtimeMs)
    throw new Error("Changed input");
  return bytes;
};

const [index, ref, archive, flag, packument, registry, metadataUrl, tarball, ...extra] = Bun.argv.slice(2);
if (
  !index ||
  !ref ||
  !archive ||
  extra.length ||
  (flag !== undefined && (flag !== "--packument" || !packument || !registry || !metadataUrl || !tarball))
) {
  console.error(
    "Usage: bun run scripts/check-reviewed-npm.ts <index.json> index:<name> <package.tgz> [--packument <metadata.json> <registry> <metadata-url> <expected-tarball-url>]",
  );
  process.exitCode = 2;
} else {
  try {
    const document = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      await readInput(index, SOURCE_INDEX_MAX_BYTES),
    );
    const bytes = await readInput(archive, 16 * 1024 * 1024);
    const evidence =
      packument && registry && metadataUrl && tarball
        ? { packument: await readInput(packument, 4 * 1024 * 1024), registry, metadataUrl, tarball }
        : undefined;
    const result = await Effect.runPromise(Effect.result(inspectReviewedNpm(document, ref, bytes, evidence)));
    if (result._tag === "Failure") {
      const error = result.failure;
      const hint =
        error._tag === "TemplateSourceError"
          ? error.remediation
          : error._tag === "SourceIndexDecodeError"
            ? "Check the candidate index format and unique names."
            : "Check the files-only declaration and output paths.";
      console.error(error._tag, "kind" in error ? error.kind : "", hint);
      process.exitCode = 1;
    } else {
      console.log(JSON.stringify(result.success));
    }
  } catch {
    console.error("Could not inspect the local index, npm tarball or metadata. Check their format and size.");
    process.exitCode = 1;
  }
}
