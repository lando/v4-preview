import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { kitContentDigest } from "./descriptor.ts";
import { sdkContentEntries } from "./sdk-tree.ts";

/**
 * Receipt inside the generated `sdk/dist`, recording the tree the declarations were built
 * from. It is a build artifact: `sdk/dist` is ignored, and the digest excludes it.
 */
export const SDK_DECLARATION_RECEIPT_FILE = "dist/.lando-sdk-declarations.json";

export const SDK_DECLARATION_RECEIPT_SCHEMA_VERSION = 1;

export interface SdkDeclarationReceipt {
  readonly schemaVersion: typeof SDK_DECLARATION_RECEIPT_SCHEMA_VERSION;
  /** Normalized digest of `src` and `dist`, excluding maps, build state, and the receipt. */
  readonly digest: string;
  readonly files: number;
}

export const sdkDeclarationReceiptPath = (sdkDirectory: string): string =>
  join(sdkDirectory, SDK_DECLARATION_RECEIPT_FILE);

/** The digest a declaration build must record, and the packer must find recorded. */
export const sdkContentDigest = async (sdkDirectory: string): Promise<string> =>
  kitContentDigest(await sdkContentEntries(sdkDirectory));

export const readSdkDeclarationReceipt = async (
  sdkDirectory: string,
): Promise<SdkDeclarationReceipt | undefined> => {
  const text = await readFile(sdkDeclarationReceiptPath(sdkDirectory), "utf8").catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  });
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as Partial<SdkDeclarationReceipt>;
    if (
      parsed.schemaVersion !== SDK_DECLARATION_RECEIPT_SCHEMA_VERSION ||
      typeof parsed.digest !== "string" ||
      typeof parsed.files !== "number"
    )
      return undefined;
    return { schemaVersion: parsed.schemaVersion, digest: parsed.digest, files: parsed.files };
  } catch {
    return undefined;
  }
};

/** Generator entry point: record the tree the declarations were just built from. */
export const writeSdkDeclarationReceipt = async (sdkDirectory: string): Promise<void> => {
  const entries = await sdkContentEntries(sdkDirectory);
  const receipt: SdkDeclarationReceipt = {
    schemaVersion: SDK_DECLARATION_RECEIPT_SCHEMA_VERSION,
    digest: kitContentDigest(entries),
    files: entries.length,
  };
  const path = sdkDeclarationReceiptPath(sdkDirectory);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(receipt, null, 2)}\n`);
};

/**
 * Packing gate: the workspace's declarations must come from the recorded build of its
 * sources. A stale or missing receipt is a contributor error, never a reason to build
 * declarations while packing.
 */
export const assertSdkDeclarationReceipt = async (sdkDirectory: string): Promise<void> => {
  const receipt = await readSdkDeclarationReceipt(sdkDirectory);
  if (receipt === undefined)
    throw new Error(
      `sdk/${SDK_DECLARATION_RECEIPT_FILE} is missing, so Lando cannot tell whether sdk/dist matches sdk/src. Run \`bun run codegen\` (the sdk-declarations entry) and retry.`,
    );
  const digest = await sdkContentDigest(sdkDirectory);
  if (digest !== receipt.digest)
    throw new Error(
      `sdk/dist is stale: its normalized digest ${digest} does not match the recorded ${receipt.digest}. Run \`bun run codegen\` (the sdk-declarations entry), then retry; packing never builds declarations.`,
    );
};
