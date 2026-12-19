import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { LANDOFILE_LAYER_POSITIONS } from "@lando/landofile/layers";
import { composeProjectLandofileDocument } from "@lando/landofile/root-compile";
import { landofileSourceDigest } from "@lando/landofile/source-file";
import { isPathWithin } from "@lando/paths";
import { invalidManifest } from "@lando/scaffold/template";
import { Effect } from "effect";
import type { Output } from "./files";

/** Inspect only the planned project files. This never reads or evaluates an authored root on disk. */
export const inspectLandoCandidate = Effect.fn("Template.inspectLandoCandidate")(function* (
  root: string,
  outputs: ReadonlyMap<string, Output>,
) {
  const candidates = [];
  for (const position of LANDOFILE_LAYER_POSITIONS) {
    if (outputs.has(`${position.basename}.ts`))
      return yield* invalidManifest("A Lando fragment requires a plain YAML project Landofile.");
    const path = `${position.basename}.yml`;
    const output = outputs.get(path);
    if (output !== undefined)
      candidates.push({
        layer: { ...position, filePath: join(root, path) },
        content: yield* decodeCandidate(output.content),
      });
  }
  return yield* composeProjectLandofileDocument(root, candidates, (sourceRoot, source) =>
    Effect.gen(function* () {
      const filePath = isAbsolute(source) ? source : resolve(sourceRoot, source);
      if (!isPathWithin(root, filePath))
        return yield* invalidManifest("The candidate Landofile includes a file outside the project.");
      const output = outputs.get(relative(root, filePath).split(sep).join("/"));
      if (output === undefined)
        return yield* invalidManifest("The candidate Landofile includes a file outside the template plan.");
      const content = yield* decodeCandidate(output.content);
      return { content, digest: landofileSourceDigest(output.content), filePath };
    }),
  );
});

export const decodeCandidate = (content: Uint8Array) =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content),
    catch: () => invalidManifest("The candidate Landofile must be valid UTF-8."),
  });
