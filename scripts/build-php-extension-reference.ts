#!/usr/bin/env bun
import { resolve } from "node:path";
import {
  SUPPORTED_PHP_VERSIONS,
  type SupportedPhpVersion,
} from "../plugins/service-lando/src/services/default-images.ts";
import {
  PHP_EXTENSION_NAMES,
  type PhpExtensionName,
  phpExtensionSource,
  phpLoadedExtensions,
} from "../plugins/service-lando/src/services/php-extension-catalog.ts";

const OUTPUT = resolve(import.meta.dirname, "../docs/reference/php-extensions.mdx");

const code = (value: string): string => `\`${value}\``;

/** How a version gets the extension: its table text, or `undefined` when Lando has none for it. */
const origin = (name: PhpExtensionName, version: SupportedPhpVersion) => {
  if (phpLoadedExtensions(version).has(name)) return { source: "Already loaded", release: "-" };
  const source = phpExtensionSource(name, version);
  if (source === undefined) return undefined;
  if (source.kind === "core") return { source: "PHP source", release: "Same as PHP" };
  const github = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/archive\/([0-9a-f]{40})\.tar\.gz$/u.exec(
    source.release.url,
  );
  const repo = github?.[1];
  const sha = github?.[2];
  return {
    source:
      repo === undefined || sha === undefined
        ? `[PECL](https://pecl.php.net/package/${name}/${source.release.version})`
        : `[GitHub](https://github.com/${repo}/commit/${sha})`,
    release:
      repo === undefined || sha === undefined
        ? code(source.release.version)
        : name === "yaml"
          ? `${code(source.release.version)} (${code(sha.slice(0, 8))}, pecl-file_formats-yaml#109)`
          : `${code(source.release.version)} (${code(sha.slice(0, 8))})`,
  };
};

const rows = (name: PhpExtensionName): ReadonlyArray<string> => {
  const byOrigin = Map.groupBy(SUPPORTED_PHP_VERSIONS, (version) => {
    const found = origin(name, version);
    return found === undefined ? undefined : `${found.source} | ${found.release}`;
  });
  return [...byOrigin].flatMap(([cells, versions]) =>
    cells === undefined ? [] : [`| ${code(name)} | ${cells} | ${versions.map(code).join(", ")} |`],
  );
};

export const renderPhpExtensionReference = (): string =>
  [
    "---",
    "title: PHP extensions",
    "description: Extensions a PHP service can add with extensions, where Lando gets each one, and which PHP versions support it.",
    "---",
    "",
    "{/* GENERATED FILE. Regenerate with `bun run codegen:php-extension-reference`. */}",
    "",
    "# PHP extensions",
    "",
    "Lando can add these extensions to a stock PHP service. List them under `extensions:` in your Landofile. Lando installs the version shown here, plus anything the extension needs to load.",
    "",
    "| Extension | Source | Version | PHP versions |",
    "| --- | --- | --- | --- |",
    ...PHP_EXTENSION_NAMES.flatMap(rows),
    "",
    "## Extensions that are already loaded",
    "",
    "Every stock PHP service loads these without `extensions:`. Listing one is allowed and changes nothing.",
    "",
    ...SUPPORTED_PHP_VERSIONS.map(
      (version) => `- PHP ${version}: ${[...phpLoadedExtensions(version)].sort().map(code).join(", ")}`,
    ),
    "",
    "Use `xdebug:` instead of `extensions:` for Xdebug.",
    "",
  ].join("\n");

if (import.meta.main) await Bun.write(OUTPUT, renderPhpExtensionReference());
