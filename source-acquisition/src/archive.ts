import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { archiveRecords } from "./archive-records.ts";

export const extractArchive = async (
  archiveBytes: Uint8Array,
  destDir: string,
  options?: { readonly maxDecompressedBytes?: number },
): Promise<void> => {
  const records = archiveRecords(archiveBytes, options);
  await mkdir(destDir, { recursive: true, mode: 0o755 });
  for (const record of records) {
    const target = join(destDir, record.path);
    if (record.kind === "directory") {
      await mkdir(target, { recursive: true, mode: 0o755 });
    } else {
      await mkdir(dirname(target), { recursive: true, mode: 0o755 });
      await writeFile(target, record.bytes);
    }
  }
};
