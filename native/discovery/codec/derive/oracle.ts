// Test-only in-memory verifier using the pinned reference decoder and compilers.
import { readFileSync } from "node:fs";
import { deepStrictEqual, ok } from "node:assert/strict";
import {
  COMMAND_INDEX_SCHEMA_VERSION,
  decodeAppCommandIndex,
  deriveAppCommandEntriesFingerprint,
  encodeAppCommandIndex,
  type AppCommandIndexPayload,
} from "../../engine/src/cache/command-index.ts";
import { compileToolingCommands } from "../../engine/src/cache/command-compiler.ts";
import { deriveAppCommandToolingFingerprint } from "../../engine/src/cache/command-index-derive.ts";
import { sourceContentHash } from "../../engine/src/cache/command-index-source.ts";

if (process.argv[2] === "revision") {
  const revisions = [{}, { arguments: false as const }].map((input) => {
    const [entry] = compileToolingCommands({
      name: "revision",
      tooling: { probe: { service: "web", cmd: "echo probe", ...input } },
      services: { web: { type: "node:22" } },
    } as Parameters<typeof compileToolingCommands>[0], (text) => text, {
      sourcePath: "/fixture/.lando.yml",
    });
    ok(entry?._tag === "Ready");
    return entry.input.revision;
  });
  console.log(JSON.stringify(revisions));
  process.exit(0);
}

const { source, hex } = JSON.parse(readFileSync(0, "utf8")) as {
  source: { file: string; body: string; version: string; modified: number; generated: number };
  hex: string;
};
ok(/^(?:[a-f0-9]{2})+$/u.test(hex));
const bytes = Buffer.from(hex, "hex");
const actual = decodeAppCommandIndex(bytes);
ok(actual, "The pinned decoder must accept the native encoding");

type Landofile = Parameters<typeof compileToolingCommands>[0];
type Task = NonNullable<Landofile["tooling"]>[string];
const authored = Bun.YAML.parse(source.body) as Landofile;
const wrappers: Record<string, Task> = {};
for (const [service, spec] of Object.entries(authored.services ?? {})) {
  if (spec.type === "node:22") {
    for (const name of ["npm", "npx"]) {
      wrappers[name] = {
        cmd: [name], description: `Run ${name} inside the ${service} service.`,
        service, wrapper: true, whenStopped: "park",
      } as Task;
    }
  } else if (spec.type === "postgres") {
    // The pinned summary only uses argv[0], step count and the target.
    wrappers.psql = {
      cmd: ["psql"], description: "Open the PostgreSQL client for this service.",
      service, wrapper: true,
    } as Task;
  } else {
    deepStrictEqual(spec.type, "mailpit");
  }
}
const entries = compileToolingCommands(authored, (text) => text, {
  sourcePath: source.file,
  effectiveTooling: { ...wrappers, ...authored.tooling },
});
const authoredBytes = Buffer.from(source.body, "utf8");
const content = await sourceContentHash({
  filePath: source.file,
  stats: { mtimeMs: source.modified, size: authoredBytes.length },
  landofileSources: [{ relativePath: ".lando.yml", bytes: authoredBytes }],
  includeLockfileBytes: null,
  recordedDataName: null,
}, authored.name, []);
const tooling = deriveAppCommandToolingFingerprint(authored, undefined);
const fingerprint = deriveAppCommandEntriesFingerprint(entries);
const expected: AppCommandIndexPayload = {
  schemaVersion: Number(COMMAND_INDEX_SCHEMA_VERSION),
  landoVersion: source.version,
  appName: authored.name,
  services: Object.keys(authored.services ?? {}).sort(),
  sourceFile: source.file,
  sourceEnvironment: {
    _tag: "Names", names: [],
    hash: new Bun.CryptoHasher("sha256").update("[]").digest("hex"),
  },
  sourceContentHash: content,
  sourceLocalIncludePaths: [],
  sourceReferencedFiles: [],
  sourceProjectFiles: [{ path: "package.json", present: false }, { path: ".yarnrc.yml", present: false }],
  sourceScripts: [],
  sourceMtimeMs: source.modified,
  sourceSize: authoredBytes.length,
  versionConstraints: [],
  toolingFingerprint: tooling,
  entriesFingerprint: fingerprint,
  generatedAtMs: source.generated,
  entries,
};
deepStrictEqual(actual, expected);
ok(bytes.equals(encodeAppCommandIndex(expected)), "Reference encoding must match native bytes");
const revisions = entries.map((entry) => {
  ok(entry._tag === "Ready");
  return entry.input.revision;
});
ok(revisions.length && revisions.every((revision) => revision === revisions[0]));
console.log(JSON.stringify({ tooling, revision: revisions[0], fingerprint, content }));
