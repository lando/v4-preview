import { RecipeSourceError } from "@lando/sdk/errors";
import { isGitRecipeRef, parseGitRecipeLocator } from "../../recipes/git-source";

export interface InitSourceFlags {
  readonly recipe?: string | undefined;
  readonly source?: string | undefined;
  readonly url?: string | undefined;
  readonly package?: string | undefined;
  readonly id?: string | undefined;
  readonly path?: string | undefined;
  readonly checksum?: string | undefined;
}

export interface ParsedInitSourceFlags {
  readonly ref?: string;
  readonly source?: "git" | "tarball" | "npm" | "registry";
  readonly url?: string;
  readonly package?: string;
  readonly id?: string;
  readonly path?: string;
  readonly checksum?: string;
}

export const parseInitSourceFlags = (flags: InitSourceFlags): ParsedInitSourceFlags => {
  const source = flags.source;
  if (source === undefined || source.trim() === "") {
    const gitRecipe = flags.recipe !== undefined && isGitRecipeRef(flags.recipe) ? flags.recipe : undefined;
    for (const [flag, required] of [
      ["package", "--source=npm"],
      ["url", "--source=git or --source=tarball"],
      ["path", "--source"],
      ["id", "--source=registry"],
      ["checksum", "--source=tarball"],
    ] as const) {
      if (flags[flag] === undefined || (flag === "path" && gitRecipe !== undefined)) continue;
      throw new RecipeSourceError({
        message: `lando init --${flag} requires ${required}.`,
        source: `--${flag}`,
        kind: "unsupported-source",
        remediation: `Remove --${flag}.`,
      });
    }
    if (gitRecipe === undefined) return {};
    return {
      source: "git",
      ...parseGitRecipeLocator(gitRecipe),
      ...(flags.path === undefined ? {} : { path: flags.path }),
    };
  }
  if (source !== "git" && source !== "tarball" && source !== "npm" && source !== "registry") {
    throw new RecipeSourceError({
      message: `Unsupported init source "${source}".`,
      source,
      kind: "unsupported-source",
      remediation:
        "Use --source=git/--source=tarball with --url=<url>, --source=npm with --package=<name>, or --source=registry with --id=<recipe-id>; other recipe source flags are not supported.",
    });
  }
  if (source === "npm") {
    if (flags.package === undefined || flags.package.trim() === "") {
      throw new RecipeSourceError({
        message: "lando init --source=npm requires --package=<name>[@version].",
        source,
        kind: "missing-package",
        remediation: "Pass --package=<name>[@version] with --source=npm.",
      });
    }
    return {
      source,
      package: flags.package,
      ...(flags.path === undefined ? {} : { path: flags.path }),
    };
  }
  if (source === "registry") {
    if (flags.id === undefined || flags.id.trim() === "") {
      throw new RecipeSourceError({
        message: "lando init --source=registry requires --id=<recipe-id>.",
        source,
        kind: "missing-id",
        remediation: "Pass --id=<recipe-id> with --source=registry.",
      });
    }
    return {
      source,
      id: flags.id,
      ...(flags.path === undefined ? {} : { path: flags.path }),
    };
  }
  if (flags.url === undefined || flags.url.trim() === "") {
    const urlLabel = source === "git" ? "<git-url>" : "<tarball-url>";
    throw new RecipeSourceError({
      message: `lando init --source=${source} requires --url=${urlLabel}.`,
      source,
      kind: "missing-url",
      remediation: `Pass --url=${urlLabel} with --source=${source}.`,
    });
  }
  return {
    source,
    ...(source === "git" ? parseGitRecipeLocator(flags.url) : { url: flags.url }),
    ...(flags.path === undefined ? {} : { path: flags.path }),
    ...(source === "tarball" && flags.checksum !== undefined && flags.checksum.trim() !== ""
      ? { checksum: flags.checksum }
      : {}),
  };
};
