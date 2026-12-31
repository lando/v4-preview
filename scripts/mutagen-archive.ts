import { join } from "node:path";
import { GUEST_AGENTS, type HOST_TARGETS, maxArchiveBytes } from "./mutagen-pin.ts";

const MAX_EXPANDED_BYTES = 512 * 1024 ** 2;

export const archivePython = Bun.which("python3") ?? Bun.which("python");

// Inspect release archives without creating files or executing any bundled binary.
export const verifyMutagenArchive = async (
  bytes: Uint8Array,
  host: (typeof HOST_TARGETS)[number],
): Promise<void> => {
  if (bytes.length > maxArchiveBytes) throw new Error("Compressed Mutagen archive exceeds the limit.");
  if (archivePython === null) throw new Error("Mutagen archive verification requires Python 3.");
  const proc = Bun.spawn(
    [
      archivePython,
      "-I",
      join(import.meta.dirname, "inspect-mutagen.py"),
      host.ext,
      host.cli,
      String(maxArchiveBytes),
      String(MAX_EXPANDED_BYTES),
      ...GUEST_AGENTS.map((agent) => agent.member),
    ],
    { stdin: bytes, stdout: "ignore", stderr: "pipe", timeout: 30_000 },
  );
  const [exit, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (exit !== 0) throw new Error(`Invalid Mutagen archive for ${host.slug}: ${stderr.trim() || exit}.`);
};
