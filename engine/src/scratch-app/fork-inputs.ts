import { join, relative } from "node:path";
import { expandHostHomePath, isPathWithin } from "@lando/paths";
import { LandofileValidationError } from "@lando/sdk/errors";
import {
  type LoadScopedLandofile,
  type ServiceConfig,
  type ValidationIssuePath,
  validationIssue,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { bindSource } from "../planner/authored-mount-entry.ts";
import { seccompProfile } from "../planner/seccomp-profiles.ts";
import { physicalBind } from "../project-approval/host-files.ts";
import {
  CurrentScratchApproval,
  type ScratchApproval,
  scratchSourceFile,
} from "../project-approval/scratch-approval.ts";
import { isComposeBuild } from "../services/compose-build-artifact.ts";

type InputOrigin = { readonly appRoot: string; readonly file: string; readonly entry: ValidationIssuePath };

/** The full fork whose copy is at `appRoot`. */
const fullForkAt = (appRoot: string) =>
  Effect.map(CurrentScratchApproval, (approval) =>
    approval?.full === true && approval.managed?.root === appRoot
      ? { approval, sourceRoot: approval.source.root, copyRoot: appRoot }
      : undefined,
  );
type FullFork = NonNullable<Effect.Success<ReturnType<typeof fullForkAt>>>;

/** Resolve the final authored value from the source layout, but take inside files from the copy. */
const resolveInput = Effect.fnUntraced(function* (
  { approval, sourceRoot, copyRoot }: FullFork,
  path: string,
  { file, entry }: InputOrigin,
) {
  if (path.trim() === "") return path;
  const source = bindSource(path, sourceRoot);
  if (source === expandHostHomePath(path)) return path;
  const refuse = () => {
    const message = `Unable to resolve the fork input ${source} from the source app.`;
    const remediation =
      "Check that the path is readable and that its links point to the intended file or directory.";
    return new LandofileValidationError({
      message,
      remediation,
      file: scratchSourceFile(approval, file),
      issues: [validationIssue(entry, message, remediation)],
    });
  };
  const physical = (path: string) => Effect.tryPromise({ try: () => physicalBind(path), catch: refuse });
  const sourceTarget = yield* physical(source);
  // The copy never supplies the link that chooses an outside input.
  if (!isPathWithin(sourceRoot, sourceTarget)) return sourceTarget;
  const local = relative(sourceRoot, sourceTarget);
  const target = join(copyRoot, local);
  if ((yield* physical(target)) !== target) return yield* refuse();
  return `./${local}`;
});

const at = (origin: InputOrigin, ...path: ValidationIssuePath): InputOrigin => ({
  ...origin,
  entry: [...origin.entry, ...path],
});

export const resolveForkEnvFiles = Effect.fnUntraced(function* (
  files: readonly string[],
  origin: InputOrigin,
) {
  const fork = yield* fullForkAt(origin.appRoot);
  if (fork === undefined) return files;
  return yield* Effect.forEach(files, (path, index) => resolveInput(fork, path, at(origin, index)));
});

export const resolveForkServiceInputs = Effect.fnUntraced(function* (
  service: ServiceConfig,
  origin: InputOrigin,
) {
  const fork = yield* fullForkAt(origin.appRoot);
  if (fork === undefined) return service;
  const { build, env_file, security_opt } = service;
  return {
    ...service,
    ...(env_file === undefined
      ? {}
      : { env_file: yield* resolveForkEnvFiles(env_file, at(origin, "env_file")) }),
    ...(build === undefined || !isComposeBuild(build)
      ? {}
      : {
          build: {
            ...build,
            context: yield* resolveInput(fork, build.context, at(origin, "build", "context")),
          },
        }),
    ...(security_opt === undefined
      ? {}
      : {
          security_opt: yield* Effect.forEach(security_opt, (option, index) => {
            const profile = seccompProfile(option);
            return profile?.kind !== "file"
              ? Effect.succeed(option)
              : Effect.map(resolveInput(fork, profile.path, at(origin, "security_opt", index)), (path) =>
                  path === profile.path ? option : `seccomp=${path}`,
                );
          }),
        }),
  };
});

export const resolveForkSecretInputs = Effect.fnUntraced(function* (
  document: LoadScopedLandofile["document"],
  origin: Omit<InputOrigin, "entry">,
) {
  const fork = yield* fullForkAt(origin.appRoot);
  if (fork === undefined || document.secrets === undefined) return document;
  const grants = new Set(
    Object.values(document.services ?? {}).flatMap(({ secrets = [], build }) =>
      [...secrets, ...(build?.secrets ?? [])].map(({ source }) => source),
    ),
  );
  const secrets = yield* Effect.forEach(Object.entries(document.secrets), ([name, secret]) =>
    secret.file === undefined || !grants.has(name)
      ? Effect.succeed([name, secret] as const)
      : Effect.map(
          resolveInput(fork, secret.file, { ...origin, entry: ["secrets", name, "file"] }),
          (file) => [name, { ...secret, file }] as const,
        ),
  );
  return { ...document, secrets: Object.fromEntries(secrets) };
});

export const reportForkInputError = (fork: ScratchApproval | undefined, error: unknown): unknown =>
  fork?.full !== true || !(error instanceof LandofileValidationError)
    ? error
    : new LandofileValidationError({
        ...error,
        message: error.message,
        file: scratchSourceFile(fork, error.file),
        issues: error.issues.map((issue) =>
          issue.source !== undefined && "file" in issue.source && issue.source.file !== undefined
            ? { ...issue, source: { ...issue.source, file: scratchSourceFile(fork, issue.source.file) } }
            : issue,
        ),
      });
