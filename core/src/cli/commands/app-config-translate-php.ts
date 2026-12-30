import { isPlainRecord } from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic, ConfigTranslateDocument } from "@lando/sdk/schema";

const composerRequirements = (bytes: Uint8Array): ReadonlySet<string> => {
  let manifest: unknown;
  try {
    manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return new Set();
    throw error;
  }
  if (!isPlainRecord(manifest)) return new Set();
  const require = manifest.require;
  if (!isPlainRecord(require)) return new Set();
  return new Set(
    Object.entries(require).flatMap(([name, constraint]) =>
      name.startsWith("ext-") && typeof constraint === "string" && constraint.trim() !== ""
        ? [name.slice(4)]
        : [],
    ),
  );
};

export const reviewPhpExtensions = (
  diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>,
  options: { readonly composer: ConfigTranslateDocument | undefined; readonly allowAppend: boolean },
): ReadonlyArray<ConfigTranslateDiagnostic> => {
  if (!diagnostics.some((diagnostic) => diagnostic.compatibility?._tag === "PhpExtensions"))
    return diagnostics;
  const required = options.composer === undefined ? undefined : composerRequirements(options.composer.bytes);
  return diagnostics.map((diagnostic) => {
    const review = diagnostic.compatibility;
    if (review?._tag !== "PhpExtensions") return diagnostic;
    const { appendSelector, ...facts } = review;
    const projectRequires =
      required === undefined || required.size === 0
        ? []
        : [...new Set([...review.configured, ...review.missing, ...review.uncertain, ...review.unavailable])]
            .filter((name) => required.has(name))
            .sort();
    return {
      ...diagnostic,
      compatibility: {
        ...facts,
        ...(options.allowAppend && appendSelector !== undefined ? { appendSelector } : {}),
        ...(projectRequires.length > 0 ? { projectRequires } : {}),
      },
    };
  });
};
