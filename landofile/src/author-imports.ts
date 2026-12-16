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
  // Bun's fast JSX scan reports synthetic React requires even for a local classic factory.
  const imports =
    !scanOnly && /\.[jt]sx$/iu.test(file)
      ? new Bun.Transpiler({ loader: "js" }).scanImports(transpiler.transformSync(content))
      : transpiler.scanImports(content);
  return imports.map(({ path, kind }) => ({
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
