import { sha256Hex } from "@lando/sdk/digest";
import { Brand } from "effect";
import { mountedFileBytes } from "./candidate-root.ts";

export type LandofileSourceDigest = Brand.Branded<string, "LandofileSourceDigest">;
const brandDigest = Brand.nominal<LandofileSourceDigest>();

export const landofileSourceDigest = (bytes: Uint8Array): LandofileSourceDigest =>
  brandDigest(sha256Hex(bytes));

export const sameSourceDigest = (left: LandofileSourceDigest, right: LandofileSourceDigest): boolean =>
  left === right;

/** One read of a file-backed Landofile source: decoded text and the SHA-256 of the exact bytes read. */
export interface SourceFileSnapshot {
  readonly content: string;
  readonly digest: LandofileSourceDigest;
}

// TextDecoder drops a leading UTF-8 BOM exactly as Bun.file().text() does. The digest keeps it, so
// verification against the file on disk sees the same bytes and a BOM-only edit still counts as a change.
export const readSourceFile = async (path: string): Promise<SourceFileSnapshot> => {
  const bytes = mountedFileBytes(path) ?? (await Bun.file(path).bytes());
  return { content: new TextDecoder().decode(bytes), digest: landofileSourceDigest(bytes) };
};
