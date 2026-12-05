import { join } from "node:path";
import { detectTemplateDirective } from "@lando/landofile/template-render";
import {
  ConfigError,
  LandofileWriteValidationError,
  NotImplementedError,
  isErrnoCode,
} from "@lando/sdk/errors";
import { validationIssue } from "@lando/sdk/schema";
import { writeFileAtomicScoped } from "@lando/state-store/atomic";
import { Effect, Semaphore } from "effect";
import { findDiscoveredLandofilePath } from "../services/landofile-live.ts";

export const appConfigFileAtRoot = Effect.fnUntraced(function* (appRoot: string, subcommand: string) {
  const typescript = join(appRoot, ".lando.ts");
  const exists = yield* Effect.tryPromise({
    try: () => Bun.file(typescript).exists(),
    catch: (cause) =>
      new ConfigError({
        message: "Failed to inspect the canonical Landofile.",
        cause,
        remediation: "Ensure the app root Landofile exists and is readable, then retry.",
      }),
  });
  if (subcommand !== "validate" && exists)
    return yield* Effect.fail(
      new NotImplementedError({
        message: `\`lando app config ${subcommand}\` does not support the TypeScript Landofile at ${typescript}.`,
        commandId: "app:config",
        remediation:
          "Edit the TypeScript source directly, or inspect it with `lando app config view --source resolved`.",
      }),
    );
  return { appRoot, inputPath: join(appRoot, ".lando.yml") };
});

export const resolveAppConfigFile = Effect.fn("AppConfig.resolveFile")(function* (
  cwd: string | undefined,
  subcommand: string,
) {
  const { appRoot } = yield* findDiscoveredLandofilePath(cwd);
  return yield* appConfigFileAtRoot(appRoot, subcommand);
});

const readAppConfigBytes = (file: string) =>
  Bun.file(file)
    .bytes()
    .catch((cause: unknown) => {
      if (isErrnoCode(cause, "ENOENT")) return undefined;
      throw cause;
    });

export const readAppConfigSnapshot = (file: string) =>
  Effect.tryPromise({
    try: () => readAppConfigBytes(file),
    catch: (cause) =>
      new ConfigError({
        message: `Failed to read ${file}`,
        path: file,
        cause,
        remediation: `Fix permissions on ${file} or restore it from version control.`,
      }),
  });

type AppConfigSnapshot = Uint8Array | undefined;
type MutationVerb = "set" | "unset" | "edit";

export const appConfigSnapshotText = (bytes: AppConfigSnapshot): string => new TextDecoder().decode(bytes);

export const mutableAppConfigText = (file: string, content: string, subcommand: "set" | "unset") => {
  const directive = detectTemplateDirective(content);
  return directive === undefined
    ? Effect.succeed(content)
    : Effect.fail(
        new NotImplementedError({
          message: `\`lando app config ${subcommand}\` does not support the templated Landofile at ${file} (\`template: ${directive.engineId}\`).`,
          commandId: "app:config",
          remediation: "Use `lando app config edit` to preserve the template directive and authored source.",
        }),
      );
};

const snapshotsMatch = (expected: AppConfigSnapshot, current: AppConfigSnapshot) =>
  expected === undefined
    ? current === undefined
    : current !== undefined && Buffer.compare(expected, current) === 0;

const staleAppConfig = (file: string, verb: MutationVerb) =>
  new LandofileWriteValidationError({
    file,
    message:
      verb === "edit"
        ? "The app Landofile changed while the editor was open."
        : `The app Landofile changed during config ${verb}.`,
    issues: [validationIssue([], "The current Landofile no longer matches the original source.")],
    remediation:
      verb === "edit"
        ? "Reopen `lando app:config edit` and apply your changes to the current file."
        : `Review the current file, then retry \`lando app:config ${verb}\`.`,
  });

export const assertAppConfigSnapshot = (file: string, snapshot: AppConfigSnapshot, verb: MutationVerb) =>
  readAppConfigSnapshot(file).pipe(
    Effect.flatMap((current) =>
      snapshotsMatch(snapshot, current) ? Effect.void : Effect.fail(staleAppConfig(file, verb)),
    ),
  );

// Nested sibling fibers can inherit the same app lock. Serialize publication
// for each canonical Landofile, leaving validation and editor waits outside.
const publicationGates = new Map<string, { readonly semaphore: Semaphore.Semaphore; users: number }>();

export const writeAppConfigFile = (
  appRoot: string,
  file: string,
  content: string,
  snapshot: AppConfigSnapshot,
  verb: MutationVerb,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const gate = publicationGates.get(file) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
      gate.users++;
      publicationGates.set(file, gate);
      return gate;
    }),
    (gate) =>
      gate.semaphore.withPermit(
        appConfigFileAtRoot(appRoot, verb).pipe(
          Effect.andThen(
            writeFileAtomicScoped(file, content, {
              // This check runs after staging and fsync. External writers can
              // still change or create the target between the check and rename.
              beforeCommit: async () => {
                if (!snapshotsMatch(snapshot, await readAppConfigBytes(file)))
                  throw staleAppConfig(file, verb);
              },
            }).pipe(
              Effect.catch((cause) =>
                Effect.fail(
                  cause instanceof LandofileWriteValidationError
                    ? cause
                    : new ConfigError({
                        message: `Failed to write ${file}`,
                        path: file,
                        cause,
                        remediation: `Make ${file} and its parent directory writable, then retry.`,
                      }),
                ),
              ),
            ),
          ),
        ),
      ),
    (gate) =>
      Effect.sync(() => {
        if (--gate.users === 0) publicationGates.delete(file);
      }),
  );
