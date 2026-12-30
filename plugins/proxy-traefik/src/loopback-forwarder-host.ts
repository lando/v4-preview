import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isErrnoCode } from "@lando/sdk/errors";
import type { ProcessResult, ProcessRunner } from "@lando/sdk/services";
import { acquireAdvisoryLockAt } from "@lando/state-store/lock";
import { Effect, Scope } from "effect";
import {
  FORWARDER_GENERATION,
  FORWARDER_LABEL,
  FORWARDER_PLIST_MARKER,
  FORWARDER_SCHEMES,
  type ForwarderHops,
  type ForwarderScheme,
  forwarderGeneration,
  readForwarderPlist,
} from "./loopback-forwarder-plist.ts";
import { unloadForwarderScript } from "./loopback-forwarder-script.ts";

const LAUNCHCTL = "/bin/launchctl";

type FileObservation =
  | { readonly kind: "missing" | "unsafe" }
  | { readonly kind: "file"; readonly text: string };
export interface ForwarderHost {
  readonly directory: string;
  readonly label: string;
  readonly domain: string;
  readonly launchctl: string;
  readonly run: (args: readonly string[]) => Effect.Effect<ProcessResult, unknown>;
  readonly shell: (script: string) => Effect.Effect<ProcessResult, unknown>;
  readonly read: (path: string) => Effect.Effect<FileObservation, unknown>;
  readonly canonical: (path: string) => Effect.Effect<string, unknown>;
  readonly exists: (path: string) => Effect.Effect<boolean, unknown>;
}

const canonicalPath = async (path: string): Promise<string> => {
  try {
    return await realpath(path);
  } catch (cause) {
    if (!isErrnoCode(cause, "ENOENT")) throw cause;
    const absolute = resolve(path);
    const parent = dirname(absolute);
    if (parent === absolute) throw cause;
    return join(await canonicalPath(parent), basename(absolute));
  }
};

export const makeForwarderHost = (
  input: {
    readonly directory: string;
    readonly uid: number;
    readonly label?: string;
    readonly launchctl?: string;
  },
  runner?: Pick<typeof ProcessRunner.Service, "run">,
): ForwarderHost => {
  const launchctl = input.launchctl ?? LAUNCHCTL;
  const run = (cmd: string, args: readonly string[]) =>
    runner?.run({ cmd, args, capture: true, timeoutMs: 5000 }) ??
    Effect.tryPromise(async (signal) => {
      const child = Bun.spawn([cmd, ...args], { signal, stdout: "pipe", stderr: "pipe" });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        child.stdout.text(),
        child.stderr.text(),
      ]);
      return { exitCode, stdout, stderr };
    }).pipe(Effect.timeout("5 seconds"));
  return {
    directory: input.directory,
    label: input.label ?? FORWARDER_LABEL,
    domain: `gui/${input.uid}`,
    launchctl,
    run: (args) => run(launchctl, args),
    shell: (script) => run("/bin/sh", ["-c", script]),
    read: (path) =>
      Effect.tryPromise(async (): Promise<FileObservation> => {
        await using file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const info = await file.stat();
        if (!info.isFile() || info.nlink !== 1 || info.uid !== input.uid) return { kind: "unsafe" };
        return { kind: "file", text: await file.readFile("utf8") };
      }).pipe(
        Effect.catch(
          (error): Effect.Effect<FileObservation, unknown> =>
            isErrnoCode(error.cause, "ENOENT")
              ? Effect.succeed({ kind: "missing" as const })
              : isErrnoCode(error.cause, "ELOOP")
                ? Effect.succeed({ kind: "unsafe" as const })
                : Effect.fail(error),
        ),
      ),
    canonical: (path) => Effect.tryPromise(() => canonicalPath(path)),
    exists: (path) =>
      Effect.tryPromise(() => stat(path)).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          isErrnoCode(error.cause, "ENOENT") ? Effect.succeed(false) : Effect.fail(error),
        ),
      ),
  };
};

export const userForwarderHost = (runner?: Pick<typeof ProcessRunner.Service, "run">): ForwarderHost => {
  const { homedir, uid } = userInfo();
  return makeForwarderHost({ directory: join(homedir, "Library", "LaunchAgents"), uid }, runner);
};

// The existing native flock works on macOS without a CLI tool and releases on process exit.
// All data roots share the sentinel in the user's Library, outside LaunchAgents: only the
// approved install needs to create the LaunchAgents directory.
const posixAccess = { enforce: async () => undefined, verify: async () => undefined };
export const withForwarderLock = <A, E, R>(host: ForwarderHost, body: Effect.Effect<A, E, R>) =>
  Effect.scopedWith((scope) =>
    acquireAdvisoryLockAt(join(dirname(host.directory), `.${host.label}.lck`), "loopback-forwarder", {
      wait: "operation",
      resource: "the macOS loopback forwarder",
      privateFileAccess: posixAccess,
    }).pipe(Effect.provideService(Scope.Scope, scope), Effect.andThen(body)),
  );

type Agent = {
  readonly label: string;
  readonly scheme: ForwarderScheme;
  readonly path: string;
  readonly target: string;
};
export const forwarderAgents = (host: ForwarderHost, directory = host.directory) =>
  FORWARDER_SCHEMES.map((scheme): Agent => {
    const label = `${host.label}.${scheme}`;
    return { label, scheme, path: join(directory, `${label}.plist`), target: `${host.domain}/${label}` };
  });

const readAgent = Effect.fnUntraced(function* (host: ForwarderHost, agent: Agent) {
  const observed = yield* host.read(agent.path);
  const text = observed.kind === "file" ? observed.text : undefined;
  const plist = text === undefined ? undefined : readForwarderPlist(text, agent);
  return { agent, observed, plist, text };
});

export const hasOwnedForwarderPlist = Effect.fnUntraced(function* (
  host: ForwarderHost,
  userDataRoot: string,
) {
  const root = yield* host.canonical(userDataRoot);
  for (const agent of forwarderAgents(host)) {
    if ((yield* readAgent(host, agent)).plist?.root === root) return true;
  }
  return false;
});

type Job = {
  readonly job: "absent" | "loaded" | "foreign";
  readonly lastExitCode?: number;
};
const inspectJob = Effect.fnUntraced(function* (
  host: ForwarderHost,
  agent: Agent,
  plist: ReturnType<typeof readForwarderPlist>,
): Effect.fn.Return<Job, unknown> {
  const result = yield* host.run(["print", agent.target]);
  if (result.exitCode !== 0) {
    return { job: /could not find service/i.test(result.stderr) ? "absent" : "foreign" };
  }
  // launchctl has no structured query for origin. An unrecognized print format fails closed.
  const origin = /^\s*path = (.+)$/m.exec(result.stdout)?.[1];
  if (origin === undefined) return { job: "foreign" };
  if ((yield* host.canonical(origin)) !== agent.path || plist === undefined) return { job: "foreign" };
  const expected = `${FORWARDER_GENERATION} => ${forwarderGeneration({ label: agent.label, ...plist })}`;
  if (!result.stdout.split("\n").some((line) => line.trim() === expected)) return { job: "foreign" };
  const lastExitCode = Number(/^\s*last exit code = (-?\d+)$/m.exec(result.stdout)?.[1]);
  return { job: "loaded", ...(Number.isSafeInteger(lastExitCode) ? { lastExitCode } : {}) };
});

export const inspectForwarder = Effect.fn("LoopbackForwarder.inspect")(function* (
  host: ForwarderHost,
  userDataRoot: string,
) {
  const directory = yield* host.canonical(host.directory);
  const root = yield* host.canonical(userDataRoot);
  const entries = yield* Effect.forEach(forwarderAgents(host, directory), (agent) =>
    Effect.gen(function* () {
      const file = yield* readAgent(host, agent);
      const job = yield* inspectJob(host, agent, file.plist);
      return { ...file, ...job };
    }),
  );
  const owners = new Set(entries.flatMap(({ plist }) => (plist === undefined ? [] : [plist.root])));
  let ownership: "absent" | "owned" | "other-root" | "missing-root" | "unmarked" | "malformed";
  const [owner] = owners;
  if (
    entries.some(
      ({ observed, job, plist }) =>
        job === "foreign" || (observed.kind === "missing" ? job !== "absent" : plist === undefined),
    ) ||
    owners.size > 1
  )
    ownership = entries.some(({ text }) => text?.includes(FORWARDER_PLIST_MARKER) === true)
      ? "malformed"
      : "unmarked";
  else if (owner === undefined) ownership = "absent";
  else if (owner === root) ownership = "owned";
  else ownership = (yield* host.exists(owner)) ? "other-root" : "missing-root";
  const http = entries.find(({ agent }) => agent.scheme === "http")?.plist?.hop;
  const https = entries.find(({ agent }) => agent.scheme === "https")?.plist?.hop;
  const hops: ForwarderHops | undefined =
    http !== undefined && https !== undefined && http !== https ? { http, https } : undefined;
  return { ownership, root, directory, entries, hops, loaded: entries.every(({ job }) => job === "loaded") };
});

export type ForwarderSnapshot = Effect.Success<ReturnType<typeof inspectForwarder>>;

export const unloadOwnedForwarderJobs = Effect.fnUntraced(function* (
  host: ForwarderHost,
  snapshot: ForwarderSnapshot,
) {
  const entries = snapshot.entries.filter(
    ({ job, plist }) => job === "loaded" && plist?.root === snapshot.root,
  );
  return (
    entries.length === 0 ||
    (yield* host.shell(unloadForwarderScript(host, { ...snapshot, entries }))).exitCode === 0
  );
});

export const stopLoopbackForwarder = Effect.fnUntraced(function* (host: ForwarderHost, root: string) {
  // This root installs only inside router setup, which holds the same router mutation lock as stop.
  if (!(yield* hasOwnedForwarderPlist(host, root))) return true;
  return yield* withForwarderLock(
    host,
    Effect.gen(function* () {
      const snapshot = yield* inspectForwarder(host, root);
      const stopped = yield* unloadOwnedForwarderJobs(host, snapshot);
      return (
        stopped &&
        !snapshot.entries.some(({ job, plist }) => job === "foreign" && plist?.root === snapshot.root)
      );
    }),
  );
});
