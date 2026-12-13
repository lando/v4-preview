import { mssqlBootRecoveredFragment } from "@lando/sdk/database-creds";

/**
 * The wrapper around one SQL Server client session. It runs the client with stdout left on fd 3 and
 * stderr captured only so it can ask this boot's error log whether a refused login is real, then
 * prints that stderr and a nonce-marked verdict line. The fragment uses `exit`, so it runs in a
 * subshell and its status becomes the `if` condition. The nonce arrives as `$1` and never appears
 * in the script source, so no client diagnostic can forge a verdict. A session whose output does
 * not name a refused login never runs the fragment and prints no verdict line.
 */
const shellScript = `nonce=$1
shift
exec 3>&1
err=$( "$@" 2>&1 1>&3 )
status=$?
exec 3>&-
[ -n "$err" ] && printf '%s\\n' "$err" >&2
case "$err" in
  *"Login failed for user '"*|*"Msg 18456,"*)
    if (
${mssqlBootRecoveredFragment}
    ); then
      printf '%s\\n' "$nonce=1" >&2
    else
      printf '%s\\n' "$nonce=0" >&2
    fi
    ;;
esac
exit "$status"`;

/** One wrapped client session: the command Lando runs and the nonce that marks its verdict line. */
export interface MssqlClientShell {
  readonly command: readonly string[];
  readonly nonce: string;
}

export const mssqlClientShell = (argv: readonly string[]): MssqlClientShell => {
  const nonce = crypto.randomUUID();
  return { command: ["/bin/sh", "-c", shellScript, "lando-mssql-client", nonce, ...argv], nonce };
};

/**
 * Removes the wrapper's verdict line from captured stderr and reports it. Only the fragment's exit
 * is evidence: `1` is recovered, while `0`, a missing line, or anything else is not. Neither the
 * log text nor the removal may reach a failure, warning, or event.
 */
export const takeMssqlBootVerdict = (
  shell: MssqlClientShell,
  stderr: string,
): { readonly stderr: string; readonly recovered: boolean } => {
  const lines = stderr.split("\n");
  const verdict = lines.findIndex((line) => line === `${shell.nonce}=0` || line === `${shell.nonce}=1`);
  if (verdict < 0) return { stderr, recovered: false };
  const recovered = lines[verdict] === `${shell.nonce}=1`;
  return { stderr: lines.filter((_, index) => index !== verdict).join("\n"), recovered };
};
