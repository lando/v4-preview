import { serialize } from "node:v8";
import { landofileSourceDigest } from "@lando/landofile/source-file";
import { normalizeToolingInput } from "@lando/landofile/tooling-input-normalize";
import { sha256Hex } from "@lando/sdk/digest";
import { ToolingInputDeclaration } from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import {
  type AppCommandIndexPayload,
  COMMAND_INDEX_SCHEMA_VERSION,
} from "../../../src/cache/command-index.ts";

export const input = Result.getOrThrowWith(
  normalizeToolingInput("deploy", {
    flags: {
      environment: {
        alias: "e",
        choices: ["dev", "prod"],
        default: "dev",
        description: "Environment",
        prompt: { message: "Which environment?" },
      },
      force: { boolean: true, default: false },
      token: { sensitive: true },
    },
    args: {
      target: { order: 0, required: true, choices: ["web", "worker"], prompt: { message: "Which target?" } },
      count: { order: 1, default: 2, description: "Count" },
    },
  }),
  (error) => error,
);
export const encodedInput = Schema.encodeSync(ToolingInputDeclaration)(input);
export const entry = {
  id: "app:deploy",
  summary: "Deploy",
  _tag: "Ready" as const,
  sourceKind: "tooling" as const,
  visibility: "public" as const,
  service: "appserver",
  input,
};
export const app = {
  schemaVersion: Number(COMMAND_INDEX_SCHEMA_VERSION),
  landoVersion: "4.0.0",
  appName: "codec",
  services: ["web"],
  sourceFile: "/app/.lando.yml",
  sourceEnvironment: { _tag: "Names" as const, names: ["ENVIRONMENT"], hash: sha256Hex("environment") },
  sourceProjectFiles: [],
  sourceContentHash: sha256Hex("name: codec\n"),
  sourceLocalIncludePaths: ["/app/.lando.local.yml"],
  sourceReferencedFiles: [
    {
      absolutePath: "/app/value.txt",
      size: 5,
      mtimeMs: 10,
      sha256: landofileSourceDigest(new TextEncoder().encode("value")),
    },
  ],
  sourceScripts: [
    {
      relativePath: "check.bun.sh",
      kind: "valid" as const,
      contentDigest: sha256Hex("content"),
      metadataDigest: sha256Hex("metadata"),
    },
  ],
  sourceMtimeMs: 10,
  sourceSize: 12,
  versionConstraints: [{ range: ">=4", source: "/app/.lando.yml", layer: "canonical", order: 3 }],
  toolingFingerprint: sha256Hex("tooling"),
  entriesFingerprint: sha256Hex("entries"),
  aliasPolicy: { enabled: true, disabled: ["deploy"], custom: { ship: "deploy" } },
  generatedAtMs: 20,
  entries: [
    entry,
    {
      id: "app:check",
      summary: "Check",
      _tag: "Ready",
      sourceKind: "bun-script",
      visibility: "internal",
      input: Result.getOrThrowWith(normalizeToolingInput("check", {}), (error) => error),
    },
  ],
} satisfies AppCommandIndexPayload;

// Deliberately bypass the typed encoder to model untrusted persisted v8 objects.
export const currentAbiBytes = (magic: "LCAC", payload: unknown): Uint8Array => {
  const header = Buffer.alloc(12);
  header.write(magic);
  header.writeBigUInt64LE(COMMAND_INDEX_SCHEMA_VERSION, 4);
  return Buffer.concat([header, serialize(payload)]);
};

export const without = (value: object, key: string): object =>
  Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
