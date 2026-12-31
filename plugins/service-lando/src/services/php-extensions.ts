import { type ServiceConfig, suggestionForUnknownKey } from "@lando/sdk/schema";
import type { ServiceBuildStepIntent } from "@lando/sdk/services";
import { ServiceConfigIssue, ServiceConfigIssues } from "./_feature-helpers.ts";
import { type PhpDebianSuite, type SupportedPhpVersion, phpStockDebianSuite } from "./default-images.ts";
import {
  PHP_EXTENSION_RECIPES,
  type PhpExtensionName,
  type PhpExtensionSource,
  installablePhpExtensions,
  isPhpExtensionName,
  phpExtensionAptPackages,
  phpExtensionSource,
  phpExtensionUnavailableOnDebian,
  phpLoadedExtensions,
  phpVersionsWithExtension,
} from "./php-extension-catalog.ts";
import { phpPinnedFileAcquisition } from "./php-file-acquisition.ts";
import { PHP_IMAP_LIBC_CLIENT_PINS, phpImapLibcClientInstallCommand } from "./php-imap-libc-client.ts";
import { parallelBuildsCommand } from "./php-parallel-builds.ts";
import { peclBuildCommands, peclTarballPath } from "./php-pecl-build.ts";
import { PHP_PREREQUISITES_STEP_ID } from "./php-prerequisites.ts";
import { type PhpRuntimePolicy, phpDebianSuiteOfFamily } from "./php-runtime-policy.ts";

export const PHP_EXTENSIONS_STEP_ID = "service-lando.php:extensions" as const;

/** A name with its Composer (`ext-soap`), Debian (`php-soap`) or upper-case spelling undone. */
const canonicalSpelling = (name: string): string =>
  name
    .toLowerCase()
    .replaceAll("-", "_")
    .replace(/^ext_/u, "")
    .replace(/^(?:php|zend)_?(?=.)/u, "");

/** Why `name` cannot be used on this PHP version, or `undefined` when it can. */
const nameIssue = (
  name: string,
  version: SupportedPhpVersion,
  path: ReadonlyArray<string | number>,
  suite: PhpDebianSuite | undefined,
): ServiceConfigIssue | undefined => {
  const versions = phpVersionsWithExtension(name);
  if (versions.includes(version)) {
    if (isPhpExtensionName(name) && suite !== undefined) {
      const unavailable = phpExtensionUnavailableOnDebian(name, version, suite);
      if (unavailable !== undefined) {
        const alternatives = versions.filter(
          (other) => phpExtensionUnavailableOnDebian(name, other, suite) === undefined,
        );
        const alternativeText =
          alternatives.length > 0
            ? `, or set type to a version that has it: ${alternatives.map((other) => `php:${other}`).join(", ")}`
            : "";
        return new ServiceConfigIssue(
          path,
          `The PHP extension "${name}" is not available on PHP ${version} with Debian ${suite}.`,
          {
            reason: "extensions.unsupported-version",
            suggestion: `Remove "${name}"${alternativeText}. ${unavailable}`,
          },
        );
      }
    }
    return undefined;
  }
  if (versions.length > 0) {
    return new ServiceConfigIssue(path, `The PHP extension "${name}" is not available on PHP ${version}.`, {
      reason: "extensions.unsupported-version",
      suggestion: `Remove "${name}", or set type to a version that has it: ${versions.map((other) => `php:${other}`).join(", ")}.`,
    });
  }
  const canonical = canonicalSpelling(name);
  if (canonical === "xdebug") {
    return new ServiceConfigIssue(path, "Lando installs Xdebug through xdebug:, not extensions:.", {
      reason: "extensions.managed",
      suggestion: `Remove "${name}" from extensions and set xdebug: true on this service.`,
    });
  }
  const unknown = (suggestion: string) =>
    new ServiceConfigIssue(path, `"${name}" is not a PHP extension Lando knows.`, {
      reason: "extensions.unknown",
      suggestion,
    });
  if (phpVersionsWithExtension(canonical).length > 0) return unknown(`Write "${canonical}".`);
  const installable = installablePhpExtensions(version);
  const closest = suggestionForUnknownKey(canonical, [
    ...phpLoadedExtensions(version),
    ...installable,
    "xdebug",
  ]);
  return unknown(
    `${closest === undefined ? "" : `${closest} `}Lando can install these on PHP ${version}: ${installable.join(", ")}. Install any other extension with a build.artifact step.`,
  );
};

const authorOwnedIssue = (policy: PhpRuntimePolicy): ServiceConfigIssue | undefined => {
  const issue = (runs: string, fix: string) =>
    new ServiceConfigIssue(
      ["extensions"],
      `This PHP service ${runs}, so Lando does not install PHP extensions in it.`,
      {
        reason: "extensions.author-owned-runtime",
        suggestion: fix,
      },
    );
  switch (policy.artifactSource) {
    case "stock":
      return undefined;
    case "image":
      return issue(
        "sets its own image",
        "Remove image: to use Lando's PHP image, or remove extensions: and install them in your image or with build.artifact steps.",
      );
    case "context-build":
      return issue(
        "builds its own image",
        "Install the extensions in your Dockerfile and remove extensions:, or remove the build context to use Lando's PHP image.",
      );
    default:
      return policy.artifactSource satisfies never;
  }
};

/**
 * The extensions Lando has to install for an authored `extensions:` list, leaving out the ones its
 * image already loads. Refuses every entry it cannot provide, each at its own index.
 */
export const resolvePhpExtensions = (input: {
  readonly extensions: ServiceConfig["extensions"];
  readonly version: SupportedPhpVersion;
  readonly policy: PhpRuntimePolicy;
}): ReadonlyArray<PhpExtensionName> => {
  const { extensions = [], version, policy } = input;
  if (extensions.length === 0) return [];
  const authorOwned = authorOwnedIssue(policy);
  if (authorOwned !== undefined) throw authorOwned;
  const suite =
    policy.baseFamily.kind === "known" ? phpDebianSuiteOfFamily(policy.baseFamily.family) : undefined;
  const [first, ...rest] = extensions.flatMap(
    (name, index) => nameIssue(name, version, ["extensions", index], suite) ?? [],
  );
  if (first !== undefined) throw new ServiceConfigIssues([first, ...rest]);
  return extensions.filter(isPhpExtensionName).filter((name) => !phpLoadedExtensions(version).has(name));
};

interface PlannedExtension {
  readonly name: PhpExtensionName;
  readonly source: PhpExtensionSource;
  readonly configure: ReadonlyArray<string>;
  /** How many rounds of builds have to finish before this one can start. */
  readonly round: number;
  /** Set when PHP must read this extension's ini file after another one that sorts later. */
  readonly iniName?: string;
}

/** The chosen extensions and what they require, each in a later round than the ones it is compiled against. */
const buildOrder = (
  version: SupportedPhpVersion,
  names: ReadonlyArray<PhpExtensionName>,
): ReadonlyArray<PlannedExtension> => {
  const loaded = phpLoadedExtensions(version);
  const chosen = new Set<string>();
  const choose = (name: string): void => {
    if (loaded.has(name) || chosen.has(name) || !isPhpExtensionName(name)) return;
    chosen.add(name);
    for (const required of PHP_EXTENSION_RECIPES[name].requires ?? []) choose(required);
  };
  for (const name of names) choose(name);

  const planned = new Map<string, PlannedExtension>();
  const plan = (name: string): void => {
    if (!chosen.has(name) || planned.has(name) || !isPhpExtensionName(name)) return;
    const { configure, integrates = {}, requires = [] } = PHP_EXTENSION_RECIPES[name];
    const integrations = Object.keys(integrates).filter((other) => chosen.has(other));
    const earlier = [...requires.filter((other) => chosen.has(other)), ...integrations];
    for (const other of earlier) plan(other);
    const source = phpExtensionSource(name, version);
    if (source === undefined) throw new RangeError(`No ${name} extension for PHP ${version}.`);
    planned.set(name, {
      name,
      source,
      configure: [
        ...(configure?.(version) ?? []),
        ...integrations.flatMap((other) => integrates[other] ?? []),
      ],
      round: Math.max(0, ...earlier.map((other) => (planned.get(other)?.round ?? -1) + 1)),
      // PHP loads extensions in ini file name order.
      ...(earlier.some((other) => other > name) ? { iniName: `docker-php-ext-zz-${name}.ini` } : {}),
    });
  };
  for (const name of [...chosen].sort()) plan(name);
  return [...planned.values()];
};

const coreBuildCommands = ({ name, configure }: PlannedExtension): ReadonlyArray<string> => [
  ...(configure.length === 0 ? [] : [`docker-php-ext-configure ${name} ${configure.join(" ")}`]),
  `docker-php-ext-install -j"$(nproc)" ${name}`,
];

/** Prints what failed as the build's last line, which Lando shows with the error. */
const REPORT_FAILURE =
  'trap \'status=$?; set +x; [ "$status" = 0 ] || echo "Lando could not $doing. The output above shows why." >&2\' EXIT';

/**
 * One image build step that installs `names` and whatever they require, or `undefined` when there is
 * nothing to install. The same set always gives the same step, whatever its order or repeats.
 */
export const phpExtensionsBuildStep = (
  version: SupportedPhpVersion,
  names: ReadonlyArray<PhpExtensionName>,
  suite: PhpDebianSuite = phpStockDebianSuite(version),
): ServiceBuildStepIntent | undefined => {
  const extensions = buildOrder(version, names);
  if (extensions.length === 0) return undefined;
  const packages = [
    ...new Set(extensions.flatMap(({ name }) => phpExtensionAptPackages(name, suite))),
  ].sort();
  const imapOnTrixie = suite === "trixie" && extensions.some(({ name }) => name === "imap");
  const core = extensions.filter(({ source }) => source.kind === "core");
  const buildCommands = (extension: PlannedExtension): ReadonlyArray<string> => {
    const { name, source, configure, iniName } = extension;
    if (source.kind === "core") return coreBuildCommands(extension);
    const { sourceDir, patch } = PHP_EXTENSION_RECIPES[name];
    const patched = patch?.release === source.release.version && patch.php.includes(version);
    return peclBuildCommands({
      name,
      version: source.release.version,
      php: version,
      configure,
      ...(patched ? { patch: patch.command } : {}),
      ...(sourceDir === undefined ? {} : { sourceDir }),
      ...(iniName === undefined ? {} : { iniName }),
    });
  };
  const command = [
    REPORT_FAILURE,
    "doing='prepare the PHP extension build'",
    "set -eux",
    ...(packages.length === 0
      ? []
      : [
          `doing='install the Debian packages for these PHP extensions: ${extensions
            .filter(({ name }) => PHP_EXTENSION_RECIPES[name].apt !== undefined)
            .map(({ name }) => name)
            .join(", ")}'`,
          "apt-get -o Acquire::Retries=3 -o APT::Update::Error-Mode=any update",
          `apt-get -o Acquire::Retries=3 install -y --no-install-recommends ${packages.join(" ")}`,
        ]),
    ...(imapOnTrixie
      ? [
          ...(packages.length === 0
            ? ["apt-get -o Acquire::Retries=3 -o APT::Update::Error-Mode=any update"]
            : []),
          "doing='install libc-client2007e from pinned bookworm packages'",
          phpImapLibcClientInstallCommand(),
        ]
      : []),
    ...(packages.length === 0 && !imapOnTrixie ? [] : ["rm -rf /var/lib/apt/lists/*"]),
    `doing='build the PHP extensions for PHP ${version}'`,
    // Unpacked once here; docker-php-ext-install would unpack and delete it for every extension.
    ...(core.length === 0 ? [] : ["docker-php-source extract"]),
    ...[...Map.groupBy(extensions, ({ round }) => round)]
      .sort(([left], [right]) => left - right)
      .map(([, round]) =>
        parallelBuildsCommand(
          version,
          round.map((extension) => ({
            name:
              extension.source.kind === "core"
                ? extension.name
                : `${extension.name}-${extension.source.release.version}`,
            command: buildCommands(extension).join(" && "),
          })),
        ),
      ),
    ...(core.length === 0 ? [] : ["docker-php-source delete"]),
  ].join(" && ");
  return {
    id: PHP_EXTENSIONS_STEP_ID,
    phase: "build",
    command,
    user: "root",
    dependsOn: [PHP_PREREQUISITES_STEP_ID],
    buildKeyInputs: {
      extensions: {
        phpVersion: version,
        installed: extensions.map(({ name, source }) =>
          source.kind === "core"
            ? { name, source: source.kind }
            : { name, source: source.kind, version: source.release.version, sha256: source.release.sha256 },
        ),
        ...(imapOnTrixie ? { imapLibcClient: PHP_IMAP_LIBC_CLIENT_PINS } : {}),
      },
    },
    acquisitions: extensions.flatMap(({ name, source }) =>
      source.kind === "core"
        ? []
        : [
            phpPinnedFileAcquisition({
              tool: name,
              version: source.release.version,
              url: source.release.url,
              sha256: source.release.sha256,
              path: peclTarballPath({ name, version: source.release.version }),
              executable: false,
            }),
          ],
    ),
  };
};
