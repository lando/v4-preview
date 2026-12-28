import { isAbsolute, resolve } from "node:path";
import { isLandofileOverride, isLandofileReset, isPlainRecord, override } from "@lando/sdk/landofile";
import { isGitSource } from "@lando/source-acquisition/locator";

export const isRemoteSource = (source: string): boolean => source.startsWith("npm:") || isGitSource(source);

const mapValue = (value: unknown, transform: (plain: unknown) => unknown): unknown =>
  isLandofileReset(value)
    ? value
    : isLandofileOverride(value)
      ? override(mapValue(value.value, transform))
      : transform(value);

const rootedSource = (source: string, sourceRoot: string, appRoot: string): string =>
  sourceRoot === appRoot || isAbsolute(source) || isRemoteSource(source)
    ? source
    : resolve(sourceRoot, source);

/** One spelling for every way of writing the same fragment. */
export const normalizedToolingSource = (source: string, sourceRoot: string): string =>
  isRemoteSource(source) ? source : resolve(sourceRoot, source);

/** Which include a false `when` turns off: one with this namespace and this source. */
export const toolingIncludeIdentity = (
  { namespace, source }: { readonly namespace?: string | undefined; readonly source: string },
  sourceRoot: string,
): string => JSON.stringify([namespace ?? null, normalizedToolingSource(source, sourceRoot)]);

export const resolveToolingIncludeSourceRoots = (
  landofile: Record<string, unknown>,
  sourceRoot: string,
  appRoot: string,
): Record<string, unknown> => {
  const source = (value: unknown) =>
    mapValue(value, (plain) =>
      typeof plain === "string" ? rootedSource(plain, sourceRoot, appRoot) : plain,
    );
  const includes = mapValue(landofile.includes, (plain) =>
    Array.isArray(plain)
      ? plain.map((entry) =>
          mapValue(entry, (item) =>
            isPlainRecord(item) && item.kind === "tooling" ? { ...item, source: source(item.source) } : item,
          ),
        )
      : plain,
  );
  return { ...landofile, ...(includes === undefined ? {} : { includes }) };
};
