import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { isPathWithin } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import type { ProcessRunner } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { closureError, discoveryFailure } from "./author-closure-error.ts";
import { assertAuthorObservations } from "./author-closure-observations.ts";
import {
  AUTHOR_LIMITS,
  type AuthorClosure,
  AuthorReply,
  type AuthorRequest,
  DiscoveryRefusal,
  checkAuthorLimit,
  isPortableAuthorPath,
  limitRefusal,
} from "./author-closure-protocol.ts";
import { validateAuthorClosure } from "./author-closure-validation.ts";
import { portableRelative } from "./author-dependency-layout.ts";

export { AuthorClosureError } from "./author-closure-error.ts";
export type { AuthorClosure, AuthorEdge } from "./author-closure-protocol.ts";
export { withVerifiedAuthorEdges } from "./author-edge-replay.ts";

export interface DiscoverAuthorClosureInput {
  readonly appRoot: string;
  readonly tsLayers: readonly string[];
  readonly explicitExcludes: readonly string[];
  readonly omittedLayers: readonly string[];
  readonly scanOnly?: true;
}

const prepareRequest = async (input: DiscoverAuthorClosureInput): Promise<AuthorRequest> => {
  const appRoot = await realpath(input.appRoot);
  const { hostModules } = await import("./host-module-table.ts");
  const sourceRoot = resolve(input.appRoot);
  return {
    appRoot,
    tsLayers: input.tsLayers.map((file) => {
      const rel = portableRelative(sourceRoot, file);
      if (!isAbsolute(file) || !isPathWithin(sourceRoot, file) || !isPortableAuthorPath(rel)) {
        throw new DiscoveryRefusal({ reason: "layout", path: file });
      }
      return rel;
    }),
    explicitExcludes: input.explicitExcludes,
    omittedLayers: input.omittedLayers,
    hostSpecifiers: Object.keys(hostModules),
    ...(input.scanOnly === true ? { scanOnly: true } : {}),
  };
};

const prepareWorker = async (home: string) => {
  const { authorDependencyWorker } = await import("./generated/author-dependency-worker.ts");
  const script = join(home, "worker.mjs");
  const config = join(home, "bunfig.toml");
  const tsconfig = join(home, "tsconfig.json");
  await Promise.all([
    Bun.write(script, authorDependencyWorker),
    Bun.write(config, ""),
    Bun.write(tsconfig, "{}"),
  ]);
  const env: Record<string, string> = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home };
  if (process.platform === "win32") {
    for (const key of ["SystemRoot", "WINDIR"]) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
  }
  if (Bun.isStandaloneExecutable) env.BUN_BE_BUN = "1";
  return {
    cmd: process.execPath,
    args: ["--no-env-file", "--no-install", `--config=${config}`, `--tsconfig-override=${tsconfig}`, script],
    cwd: home,
    env,
    replaceEnv: true,
    capture: true,
    timeoutMs: AUTHOR_LIMITS.milliseconds,
  };
};

const unsupportedParentOption = (argv: readonly string[]): string | undefined => {
  for (const [index, flag] of argv.entries()) {
    if (flag === "--conditions" || flag.startsWith("--conditions=")) return "Bun --conditions";
    if (flag === "--tsconfig-override" || flag.startsWith("--tsconfig-override=")) {
      return "Bun --tsconfig-override";
    }
    if (flag === "-i") return "Bun --install=fallback";
    const install =
      flag === "--install"
        ? argv[index + 1]
        : flag.startsWith("--install=")
          ? flag.slice("--install=".length)
          : undefined;
    if (install === "force" || install === "fallback") return `Bun --install=${install}`;
  }
  return undefined;
};

const discover = Effect.fnUntraced(function* (
  input: DiscoverAuthorClosureInput,
  runner: typeof ProcessRunner.Service,
) {
  if (input.tsLayers.length === 0) return { packages: [], files: [], links: [], edges: [], observations: [] };
  // Bun includes recognized BUN_OPTIONS startup flags in execArgv.
  const unsupported = unsupportedParentOption(process.execArgv);
  if (unsupported !== undefined) {
    return yield* closureError({ reason: "unsupported", path: input.appRoot, rule: unsupported });
  }
  const request = yield* Effect.tryPromise({ try: () => prepareRequest(input), catch: discoveryFailure });
  const stdin = JSON.stringify(request);
  yield* Effect.try({
    try: () => checkAuthorLimit("protocol bytes", Buffer.byteLength(stdin), { path: input.appRoot }),
    catch: discoveryFailure,
  });
  const home = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => mkdtemp(join(tmpdir(), "lando-author-deps-")), catch: discoveryFailure }),
    (home) => Effect.promise(() => rm(home, { force: true, recursive: true }).catch(() => undefined)),
  );
  const options = yield* Effect.tryPromise({ try: () => prepareWorker(home), catch: discoveryFailure });
  const result = yield* runner
    .run({ ...options, stdin })
    .pipe(
      mapFailures((error) =>
        error._tag === "ProcessTimeoutError"
          ? discoveryFailure(limitRefusal("milliseconds", { path: input.appRoot }))
          : closureError({ reason: "worker", path: input.appRoot }),
      ),
    );
  if (result.exitCode !== 0) return yield* closureError({ reason: "worker", path: input.appRoot });
  return yield* Effect.try({
    try: () => {
      checkAuthorLimit("protocol bytes", Buffer.byteLength(result.stdout), { path: input.appRoot });
      const reply = Schema.decodeUnknownSync(Schema.fromJsonString(AuthorReply))(result.stdout);
      switch (reply._tag) {
        case "refused":
          throw new DiscoveryRefusal({ path: input.appRoot, ...reply.failure });
        case "resolved":
          return validateAuthorClosure(request, reply.closure);
        default:
          return reply satisfies never;
      }
    },
    catch: discoveryFailure,
  });
});

export const discoverAuthorClosure = (
  input: DiscoverAuthorClosureInput,
  runner: typeof ProcessRunner.Service,
) => Effect.scoped(discover(input, runner));

export const verifyAuthorClosure = (closure: AuthorClosure) =>
  Effect.try({ try: () => assertAuthorObservations(closure.observations), catch: discoveryFailure });
