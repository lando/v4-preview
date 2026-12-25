import { dirname, resolve } from "node:path";
import { isPathWithin } from "@lando/paths";
import { isRelativeAuthorImport } from "./author-imports.ts";

const forbiddenBuiltins: ReadonlySet<string> = new Set([
  "fs",
  "fs/promises",
  "child_process",
  "http",
  "https",
  "http2",
  "net",
  "tls",
  "dgram",
  "cluster",
  "worker_threads",
  "vm",
  "dns",
  "dns/promises",
  "repl",
  "inspector",
]);

// Bun's static scan does not recognize every parenthesized or template-literal call.
export const literalRequireCalls = (content: string): readonly string[] =>
  [
    ...content.matchAll(/(?:\brequire\b|\(\s*require\s*\))\s*\(\s*(?:"([^"]*)"|'([^']*)'|`([^`$]*)`)\s*\)/gu),
  ].flatMap(([, double, single, template]) => {
    const specifier = double ?? single ?? template;
    return specifier === undefined ? [] : [specifier];
  });

export const authorImportViolation = (
  filePath: string,
  appRoot: string,
  specifier: string,
): string | undefined => {
  const protocol = /^([a-z][a-z0-9+.-]*):/iu.exec(specifier)?.[1]?.toLowerCase();
  if (protocol !== undefined && protocol !== "node") {
    return protocol === "bun" || protocol === "data"
      ? `${protocol}: imports are not allowed`
      : `remote module fetch via ${protocol}: is not allowed`;
  }
  const normalized = specifier.startsWith("node:") ? specifier.slice("node:".length) : specifier;
  if (forbiddenBuiltins.has(normalized)) return `import of node built-in "${normalized}" is not allowed`;
  if (isRelativeAuthorImport(specifier) && !isPathWithin(appRoot, resolve(dirname(filePath), specifier))) {
    return "relative import resolves outside the app root";
  }
  return undefined;
};
