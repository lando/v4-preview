import type { LandofileIncludeSource, SourceDocument } from "../src/provenance.ts";
import { landofileSourceDigest, sameSourceDigest } from "../src/source-file.ts";

export const sourceDigestTypes = (
  source: SourceDocument,
  include: LandofileIncludeSource,
  plain: string,
): void => {
  const bytesDigest = landofileSourceDigest(new TextEncoder().encode(source.content));
  sameSourceDigest(source.digest, bytesDigest);
  // @ts-expect-error Decoded text checksums are not source byte digests.
  sameSourceDigest(source.digest, include.sha256);
  // @ts-expect-error Source documents cannot carry decoded text checksums.
  const invalid: SourceDocument = { ...source, digest: include.sha256 };
  void invalid;
  // @ts-expect-error A plain string cannot stand in for a source byte digest.
  sameSourceDigest(plain, bytesDigest);
  // @ts-expect-error The constructor requires bytes, not decoded text.
  landofileSourceDigest(source.content);
};
