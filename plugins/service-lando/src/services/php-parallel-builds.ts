export interface PhpExtensionBuild {
  readonly name: string;
  /** What to call it when its build fails. */
  readonly label: string;
  readonly command: string;
}

/**
 * Shell that builds every extension at once. Each `configure` runs on one core, so building them one by
 * one leaves the others idle. A failure waits for every build, then ends the output with what failed,
 * because Lando shows the last lines.
 */
export const parallelBuildsCommand = (builds: ReadonlyArray<PhpExtensionBuild>): string => {
  const start = builds.map(
    ({ name, label, command }) =>
      `{ ( ${command} ) || { { set +x; } 2>/dev/null; echo "Lando could not build the PHP extension ${label}. The output above shows why."; exit 1; }; } > "$logs/${name}" 2>&1 & builds="$builds ${name}:$!"`,
  );
  return [
    'logs="$(mktemp -d)"',
    "builds=",
    `{ ${start.join("; ")}; }`,
    "failed=",
    'for build in $builds; do wait "${build#*:}" || failed="$failed ${build%%:*}"; done',
    'if [ -n "$failed" ]; then set +x; for ext in $failed; do cat "$logs/$ext" >&2; done; exit 1; fi',
    'rm -rf "$logs"',
  ].join(" && ");
};
