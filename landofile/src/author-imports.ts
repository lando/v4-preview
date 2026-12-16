import { createRequire, isBuiltin } from "node:module";
import { dirname, extname } from "node:path";

export interface AuthorImport {
  readonly specifier: string;
  readonly mode: "import" | "require";
}

export const isRelativeAuthorImport = (path: string): boolean =>
  path.startsWith("./") || path.startsWith("../") || path === "." || path === "..";

export const isScriptModule = (path: string): boolean => /\.(?:[cm]?[jt]s|[jt]sx)$/iu.test(path);
export const isNativeModule = (path: string): boolean => extname(path).toLowerCase() === ".node";

export const authorTranspiler = (filePath: string): Bun.Transpiler => {
  const extension = extname(filePath).toLowerCase();
  const loader =
    extension === ".tsx"
      ? "tsx"
      : extension === ".jsx"
        ? "jsx"
        : extension === ".js" || extension === ".mjs" || extension === ".cjs"
          ? "js"
          : "ts";
  return new Bun.Transpiler({ loader });
};

export const scanAuthorImports = (
  file: string,
  content: string,
  scanOnly = false,
): readonly AuthorImport[] => {
  const transpiler = authorTranspiler(file);
  const imports =
    !scanOnly && /\.[jt]sx$/iu.test(file)
      ? new Bun.Transpiler({ loader: "js" }).scanImports(transpiler.transformSync(content))
      : transpiler.scanImports(content);
  // The fast scan injects React requires even when a classic factory is specified.
  // Preserve literal references. Snapshot compilation checks all remaining requests
  // against the reviewed graph, including imports the fast scan cannot identify.
  const classicFactory =
    scanOnly && /\.[jt]sx$/iu.test(file) && /\/\*\*\s*@jsxRuntime\s+classic\s*\*\//u.test(content);
  return imports
    .filter(
      ({ path, kind }) =>
        !classicFactory ||
        kind !== "require-call" ||
        (path !== "react" && path !== "react/jsx-dev-runtime") ||
        content.includes(`"${path}"`) ||
        content.includes(`'${path}'`) ||
        content.includes(`\`${path}\``),
    )
    .map(({ path, kind }) => ({
      specifier: path,
      mode: kind === "require-call" || kind === "require-resolve" ? "require" : "import",
    }));
};

export const isAuthorImportTerminal = (specifier: string, host: ReadonlySet<string>): boolean =>
  host.has(specifier) || isBuiltin(specifier);

export const resolveAuthorImport = (importer: string, { mode, specifier }: AuthorImport): string => {
  switch (mode) {
    case "import":
      return Bun.resolveSync(specifier, dirname(importer));
    case "require":
      return createRequire(importer).resolve(specifier);
    default:
      return mode satisfies never;
  }
};
