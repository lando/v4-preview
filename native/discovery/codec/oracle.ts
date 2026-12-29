// Test-only Bun oracle. Only deserialize the harness's own synthetic records.
import {readFileSync} from "node:fs";
import {decodeAppCommandIndex, encodeAppCommandIndex, deriveAppCommandEntriesFingerprint} from "../../engine/src/cache/command-index.ts";
const bytes = readFileSync(0);
const p = decodeAppCommandIndex(bytes);
if (!p || !bytes.equals(encodeAppCommandIndex(p)) ||
    p.entriesFingerprint !== deriveAppCommandEntriesFingerprint(p.entries)) throw Error("invalid reference record");
if (process.argv[2] === "advance") {
  process.stdout.write(encodeAppCommandIndex({...p, generatedAtMs: p.generatedAtMs + 1}));
} else console.log(JSON.stringify({
  version:p.landoVersion, name:p.appName, services:p.services, file:p.sourceFile,
  content:p.sourceContentHash, modified:p.sourceMtimeMs, size:p.sourceSize,
  tooling:p.toolingFingerprint, fingerprint:p.entriesFingerprint, generated:p.generatedAtMs,
  entries:p.entries.map(e => {
    if (e._tag !== "Ready" || e.runs?.kind !== "commands") throw Error("unsupported entry");
    return {id:e.id,summary:e.summary,service:e.service,revision:e.input.revision,
      program:e.runs.program,wrapper:e.wrapper ?? false};
  })
}));
