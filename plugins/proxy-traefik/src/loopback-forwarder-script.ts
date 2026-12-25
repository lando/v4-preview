import { createHash } from "node:crypto";
import type { HostChangeStep } from "@lando/sdk/schema";
import type { ForwarderHost, ForwarderSnapshot } from "./loopback-forwarder-host.ts";
import {
  FORWARDER_GENERATION,
  type ForwarderHops,
  forwarderGeneration,
  renderForwarderPlist,
} from "./loopback-forwarder-plist.ts";
import { shQuote } from "./socket-proxy-script.ts";

const recheckFiles = (snapshot: ForwarderSnapshot): readonly string[] =>
  snapshot.entries.flatMap(({ agent, text }) => {
    const path = shQuote(agent.path);
    return [
      `[ ! -L ${path} ] || exit 73`,
      text === undefined
        ? `[ ! -e ${path} ] || exit 73`
        : `[ -f ${path} ] && checksum="$(/usr/bin/shasum -a 256 < ${path})" && [ "\${checksum%% *}" = '${createHash("sha256").update(text).digest("hex")}' ] || exit 73`,
    ];
  });

const bootout = (
  host: ForwarderHost,
  snapshot: ForwarderSnapshot,
  checkStopped = false,
): readonly string[] => {
  const launchctl = shQuote(host.launchctl);
  const jobs = snapshot.entries.flatMap(({ agent, job, plist }) => {
    if ((job !== "loaded" && !checkStopped) || plist === undefined) return [];
    const target = shQuote(agent.target);
    const generation = forwarderGeneration({ label: agent.label, ...plist });
    return [{ agent, target, generation, flag: `loaded_${agent.scheme}` }];
  });
  return [
    ...jobs.flatMap(({ agent, target, generation, flag }) => [
      `${flag}=''`,
      `if job="$(${launchctl} print ${target} 2>&1)"; then`,
      `job="$(printf '%s\\n' "$job" | /usr/bin/sed 's/^[[:space:]]*//')"`,
      `printf '%s\\n' "$job" | /usr/bin/grep -Fxq ${shQuote(`path = ${agent.path}`)} || exit 73`,
      `printf '%s\\n' "$job" | /usr/bin/grep -Fxq ${shQuote(`${FORWARDER_GENERATION} => ${generation}`)} || exit 73`,
      `${flag}=yes`,
      `else ${checkStopped ? `printf '%s\\n' "$job" | /usr/bin/grep -Fqi 'could not find service' || exit 73` : "exit 73"}; fi`,
    ]),
    ...jobs.map(({ target, flag }) => `if [ -n "$${flag}" ]; then ${launchctl} bootout ${target}; fi`),
  ];
};

export const installForwarderScript = (
  host: ForwarderHost,
  snapshot: ForwarderSnapshot,
  candidates: Readonly<Record<keyof ForwarderHops, readonly number[]>>,
): string =>
  [
    "set -eu",
    "umask 077",
    "IFS=' ' read -r http_hop https_hop || exit 73",
    ...snapshot.entries.map(
      ({ agent: { scheme } }) =>
        `case "$${scheme}_hop" in ${candidates[scheme].join("|")}) ;; *) exit 73 ;; esac`,
    ),
    ...recheckFiles(snapshot),
    `/bin/mkdir -p ${shQuote(snapshot.directory)}`,
    "http='' https='' committed='' written_http='' written_https=''",
    "cleanup() {",
    ...snapshot.entries.flatMap(({ agent, text }) => {
      const path = shQuote(agent.path);
      const scheme = agent.scheme;
      return [
        `  if [ -n "$written_${scheme}" ] && [ -z "$committed" ]; then`,
        text === undefined
          ? `    /bin/rm -f ${path}`
          : `    printf '%s' ${shQuote(text)} > "$${scheme}" && /bin/mv -f "$${scheme}" ${path}`,
        "  fi",
        `  if [ -n "$${scheme}" ]; then /bin/rm -f "$${scheme}"; fi`,
      ];
    }),
    "}",
    "trap cleanup EXIT",
    ...snapshot.entries.flatMap(({ agent }) => {
      const scheme = agent.scheme;
      return [
        `${scheme}="$(/usr/bin/mktemp ${shQuote(`${agent.path}.XXXXXX`)})"`,
        `case "$${scheme}_hop" in`,
        ...candidates[scheme].map((hop) => {
          const plist = renderForwarderPlist({ ...agent, root: snapshot.root, hop });
          return `${hop}) printf '%s' ${shQuote(plist)} > "$${scheme}" ;;`;
        }),
        "esac",
      ];
    }),
    ...bootout(host, snapshot),
    ...snapshot.entries.flatMap(({ agent }) => {
      const scheme = agent.scheme;
      return [`/bin/mv -f "$${scheme}" ${shQuote(agent.path)}`, `written_${scheme}=yes`];
    }),
    "committed=yes",
  ].join("\n");

export const removeForwarderScript = (
  host: ForwarderHost,
  snapshot: ForwarderSnapshot,
  checkStopped = false,
): string =>
  [
    "set -eu",
    ...recheckFiles(snapshot),
    ...bootout(host, snapshot, checkStopped),
    ...snapshot.entries
      .filter(({ text }) => text !== undefined)
      .map(({ agent }) => `/bin/rm -f ${shQuote(agent.path)}`),
  ].join("\n");

export const unloadForwarderScript = (host: ForwarderHost, snapshot: ForwarderSnapshot): string =>
  ["set -eu", ...recheckFiles(snapshot), ...bootout(host, snapshot)].join("\n");

export const undoForwarderInstall = (host: ForwarderHost, snapshot: ForwarderSnapshot, hops: ForwarderHops) =>
  removeForwarderScript(
    host,
    {
      ...snapshot,
      entries: snapshot.entries.map((entry) => {
        const plist = { root: snapshot.root, hop: hops[entry.agent.scheme] };
        return { ...entry, plist, text: renderForwarderPlist({ ...entry.agent, ...plist }) };
      }),
    },
    true,
  );

export const forwarderStep = (id: "install" | "remove", script: string): HostChangeStep => ({
  id,
  summary:
    id === "remove" ? "Unload and remove the owned LaunchAgents" : "Write the two loopback LaunchAgent files",
  argv: ["/bin/sh", "-c", script],
  privileged: false,
  when: "always",
});
