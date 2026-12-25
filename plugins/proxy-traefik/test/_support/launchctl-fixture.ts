import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeForwarderHost } from "../../src/loopback-forwarder-host.ts";
import { FORWARDER_GENERATION } from "../../src/loopback-forwarder-plist.ts";
import { shQuote } from "../../src/socket-proxy-script.ts";

export const launchctlFixture = async () => {
  const directory = await mkdtemp(join(tmpdir(), "lando-forwarder-tests-"));
  const root = join(directory, "data");
  const jobs = join(directory, "jobs");
  const launchctl = join(directory, "launchctl");
  await mkdir(root);
  await mkdir(jobs);
  await writeFile(
    launchctl,
    `#!/bin/sh
set -eu
jobs=${shQuote(jobs)}
target="$jobs/\${2##*/}"
case "$1" in
  bootstrap)
    name=\${3##*/}
    target="$jobs/\${name%.plist}"
    [ ! -e "$target" ] || exit 1
    generation=$(/usr/bin/sed -n 's/.*<key>${FORWARDER_GENERATION}<\\/key><string>\\([a-f0-9]*\\)<\\/string>.*/\\1/p' "$3")
    printf '\\tpath = %s\\n\\t${FORWARDER_GENERATION} => %s\\n' "$3" "$generation" > "$target"
    ;;
  print)
    [ -f "$target" ] || { echo "Could not find service" >&2; exit 113; }
    /bin/cat "$target"
    ;;
  bootout) /bin/rm "$target" ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  const host = makeForwarderHost({
    directory: join(directory, "LaunchAgents"),
    uid: process.getuid?.() ?? 0,
    launchctl,
  });
  return {
    host,
    jobs: async () => readdir(jobs),
    root,
    directory,
    [Symbol.asyncDispose]: () => rm(directory, { recursive: true, force: true }),
  };
};
