import { realpath } from "node:fs/promises";
import { basename } from "node:path";
import type { ValueOrigins } from "@lando/sdk/landofile";
import type { LandofileLayer, LoadScopedLandofile } from "@lando/sdk/schema";
import { Effect } from "effect";
import { type AuthoredOrigin, provenanceOf } from "./provenance.ts";

/**
 * The name of an app whose Landofile sets none: its real folder's name. Only a filesystem or drive
 * root has no folder name to use.
 */
export const folderAppName = Effect.fnUntraced(function* (appRoot: string) {
  // Inline and compiled loads may name a root that does not exist.
  const root = yield* Effect.tryPromise(() => realpath(appRoot)).pipe(Effect.orElseSucceed(() => appRoot));
  const name = basename(root);
  return name.trim() === "" ? "app" : name;
});

/**
 * Where a loaded Landofile's name came from. `reset` says a `name: !reset` removed the authored name,
 * so the key is still there. `file` and `layer` name the source whose `name:` won; they are absent for
 * a hand-built carrier without provenance.
 */
export type LandofileNameSource =
  | { readonly kind: "folder"; readonly reset?: true }
  | { readonly kind: "landofile"; readonly file?: string; readonly layer?: LandofileLayer };

/**
 * The origin of a name taken from the folder: the file to edit to set one, which is the Landofile, or
 * the layer whose `name: !reset` removed the name. An authored name's origin always has a path inside
 * its file.
 */
export const folderNameOrigin = (
  { file, layer }: { readonly file: string; readonly layer: LandofileLayer },
  reset: boolean,
): ValueOrigins<AuthoredOrigin> => ({
  source: { file, layer, path: [] },
  deleted: false,
  ...(reset ? { replaced: true as const } : {}),
  children: new Map(),
});

export const landofileNameSource = (
  landofile: Pick<LoadScopedLandofile, "document" | "provenance">,
): LandofileNameSource => {
  const origin = provenanceOf(landofile)?.origins.children.get("name");
  if (origin === undefined) return { kind: "landofile" };
  if (origin.source.path.length === 0) return { kind: "folder", ...(origin.replaced ? { reset: true } : {}) };
  return { kind: "landofile", file: origin.source.file, layer: origin.source.layer };
};
