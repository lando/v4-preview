import { writeStdioLine } from "@lando/renderer/native-stdio";
import type { SchemaAST } from "effect";

import { fingerprintCompiledDecoderAsts } from "./compiled-decoder-fingerprint";

interface CompiledDecoderModule {
  readonly install: (asts: ReadonlyArray<SchemaAST.AST>) => void;
  readonly fingerprint: string;
}

interface CompiledDecoderGateInput {
  readonly generated: CompiledDecoderModule;
  readonly asts: ReadonlyArray<SchemaAST.AST>;
  readonly compiledEntry: boolean;
  /** Receives the staleness warning; defaults to one stderr line. */
  readonly warn?: (line: string) => void;
}

type CompiledDecoderGateResult = "installed" | "stale";

const STALE_COMPILED_DECODERS_WARNING =
  "Generated schema decoders in core/src/cli/generated/ were built from different schemas than this checkout; using the slower interpreted decoders. Run `bun run codegen` to refresh generated modules.";

const currentFingerprints = new WeakMap<ReadonlyArray<SchemaAST.AST>, string>();
const warnedStale = new WeakSet<ReadonlyArray<SchemaAST.AST>>();

const currentFingerprintFor = (asts: ReadonlyArray<SchemaAST.AST>): string => {
  const cached = currentFingerprints.get(asts);
  if (cached !== undefined) return cached;
  const computed = fingerprintCompiledDecoderAsts(asts);
  currentFingerprints.set(asts, computed);
  return computed;
};

/**
 * Installs AOT decoders when they match the live ASTs. Compiled binaries trust their
 * build check and install without computing a fingerprint; source runs compare once
 * per AST array and fall back to interpreted decoders when the generated module is stale,
 * warning once per process because one process can dispatch several invocations.
 */
export const installCurrentCompiledDecoders = ({
  generated,
  asts,
  compiledEntry,
  warn = (line) => writeStdioLine("stderr", line),
}: CompiledDecoderGateInput): CompiledDecoderGateResult => {
  if (compiledEntry || generated.fingerprint === currentFingerprintFor(asts)) {
    generated.install(asts);
    return "installed";
  }
  if (!warnedStale.has(asts)) {
    warnedStale.add(asts);
    warn(STALE_COMPILED_DECODERS_WARNING);
  }
  return "stale";
};
