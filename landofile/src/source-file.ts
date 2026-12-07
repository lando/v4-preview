import { sha256Hex } from "@lando/sdk/digest";

/** One read of a file-backed Landofile source: decoded text and the SHA-256 of the exact bytes read. */
export interface SourceFileSnapshot {
  readonly content: string;
  readonly digest: string;
}

// TextDecoder drops a leading UTF-8 BOM exactly as Bun.file().text() does. The digest keeps it, so
// verification against the file on disk sees the same bytes and a BOM-only edit still counts as a change.
export const readSourceFile = async (path: string): Promise<SourceFileSnapshot> => {
  const bytes = await Bun.file(path).bytes();
  return { content: new TextDecoder().decode(bytes), digest: sha256Hex(bytes) };
};
