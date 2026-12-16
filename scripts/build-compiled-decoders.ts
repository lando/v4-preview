#!/usr/bin/env bun
import { resolve } from "node:path";

import { SchemaAOTCompiler } from "effect/schema";

import { fingerprintCompiledDecoderAsts } from "../core/src/cli/compiled-decoder-fingerprint.ts";
import { COMPILED_DECODER_ASTS } from "../core/src/cli/compiled-decoder-targets.ts";
import { writeFormattedOutput } from "./_codegen-output.ts";

const OUTPUT_DIR = resolve(import.meta.dirname, "../core/src/cli/generated");
const MODULE_PATH = resolve(OUTPUT_DIR, "compiled-decoders.mjs");
const DECLARATION_PATH = resolve(OUTPUT_DIR, "compiled-decoders.d.mts");

const DECLARATION = `/**
 * **GENERATED FILE** — do not edit by hand.
 *
 * Regenerate via \`bun run scripts/build-compiled-decoders.ts\`.
 */
import type { SchemaAST } from "effect";

export declare function install(asts: ReadonlyArray<SchemaAST.AST>): void;
/** Fingerprint of the schemas and Effect version these decoders were compiled from. */
export declare const fingerprint: string;
`;

if (import.meta.main) {
  const compiled = SchemaAOTCompiler.compile(
    COMPILED_DECODER_ASTS.map((ast) => ({ ast, operations: ["decode"] as const })),
  );
  const fingerprint = fingerprintCompiledDecoderAsts(COMPILED_DECODER_ASTS);
  const source = `${compiled}\nexport const fingerprint = ${JSON.stringify(fingerprint)};\n`;
  // The compiler output is several hundred KB of machine-shaped JS; Biome does not
  // finish on it in reasonable time, so only the declaration goes through formatting.
  await Bun.write(MODULE_PATH, source);
  await writeFormattedOutput(DECLARATION_PATH, DECLARATION);
  console.log(
    `[build-compiled-decoders] wrote ${MODULE_PATH} (${COMPILED_DECODER_ASTS.length} schemas, ${source.length} bytes, fingerprint ${fingerprint})`,
  );
}
