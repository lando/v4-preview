import type { SupportedPhpVersion } from "./default-images.ts";

export interface PhpExtensionBuild {
  /** What to call it when it fails, without spaces. */
  readonly name: string;
  readonly command: string;
}

/**
 * Shell that builds every extension at once. Each `configure` runs on one core, so building them one by
 * one leaves the others idle. A failure waits for every build, then ends the output with what failed,
 * because Lando shows the last lines.
 */
export const parallelBuildsCommand = (
  version: SupportedPhpVersion,
  builds: ReadonlyArray<PhpExtensionBuild>,
): string =>
  [
    'logs="$(mktemp -d)"',
    "builds=",
    `{ ${builds.map(({ name, command }) => `( ${command} ) > "$logs/${name}" 2>&1 & builds="$builds ${name}:$!"`).join("; ")}; }`,
    "failed=",
    'for build in $builds; do wait "${build#*:}" || failed="$failed ${build%%:*}"; done',
    `if [ -n "$failed" ]; then trap - EXIT; set +x; for ext in $failed; do cat "$logs/$ext" >&2 || :; echo "Lando could not build the PHP extension $ext for PHP ${version}. The output above shows why." >&2; done; exit 1; fi`,
    'rm -rf "$logs"',
  ].join(" && ");
