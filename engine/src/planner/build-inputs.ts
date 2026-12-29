import { join } from "node:path";
import { defaultDockerfile } from "@lando/container-runtime/dockerfile-frontend";
import { FileNotFoundError, isErrnoCode } from "@lando/sdk/errors";
import type { ArtifactBuildSpec, ValidationIssue, ValidationIssuePath } from "@lando/sdk/schema";
import { FileSystem } from "@lando/sdk/services";
import { Effect, Option, Result, Stream } from "effect";
import { layer as hostFileSystem } from "../services/file-system.ts";
import { requireOfferedInput } from "./input-availability.ts";

type BuildInput = Pick<ArtifactBuildSpec, "context" | "spec" | "specInline"> & { readonly name: string };
type BuildInputIssue = ValidationIssue & {
  readonly rule: "landofile.validation";
  readonly suggestion: string;
};

const buildIssue = (
  path: ValidationIssuePath,
  reason: string,
  message: string,
  suggestion: string,
): BuildInputIssue => ({ rule: "landofile.validation", reason, path, message, suggestion });

/** Inspect only the inputs needed to open the context, not every file the builder may copy. */
export const inspectBuildInputs = Effect.fnUntraced(function* (
  { name, context, spec, specInline }: BuildInput,
  checks: (path: ValidationIssuePath) => boolean = () => true,
) {
  const contextPath = ["services", name, "build", "context"];
  if (!checks(contextPath)) return undefined;
  const declaredBy = `for service ${name}`;
  const offer = (what: string, path: ValidationIssuePath, resolvedPath: string) =>
    requireOfferedInput({ what, declaredBy, path, authoredPath: resolvedPath, resolvedPath });
  yield* offer("Build folder", contextPath, context);
  const injected = yield* Effect.serviceOption(FileSystem);
  const fs = Option.isSome(injected)
    ? injected.value
    : yield* Effect.service(FileSystem).pipe(Effect.provide(hostFileSystem));
  const subject = `The build folder for service ${name}, ${context},`;
  const unreadable = buildIssue(
    contextPath,
    "build.context-unreadable",
    `${subject} can't be read.`,
    "Check the folder's read and search permissions for your user, or point build.context at a readable folder.",
  );
  const stat = yield* fs.stat(context).pipe(Effect.result);
  if (Result.isFailure(stat)) {
    const error = stat.failure;
    return error instanceof FileNotFoundError || isErrnoCode(error.cause, "ENOTDIR")
      ? buildIssue(
          contextPath,
          "build.context-missing",
          `${subject} doesn't exist.`,
          "Create the folder or change build.context to the folder with your build files.",
        )
      : unreadable;
  }
  if (!stat.success.isDirectory)
    return buildIssue(
      contextPath,
      "build.context-not-directory",
      `${subject} isn't a folder.`,
      "Point build.context at a folder, not a file. Use build.dockerfile to name a Dockerfile within it.",
    );
  const entries = yield* fs.readDir(context).pipe(Effect.result);
  if (Result.isFailure(entries)) return unreadable;

  const dockerfilePath = ["services", name, "build", "dockerfile"];
  const has = (name: string) => entries.success.includes(name);
  const inputs = [
    ...(specInline !== undefined || !checks(dockerfilePath)
      ? []
      : [
          { what: "Dockerfile", path: dockerfilePath, source: join(context, spec ?? defaultDockerfile(has)) },
        ]),
    { what: ".dockerignore", path: contextPath, source: join(context, ".dockerignore") },
  ];
  for (const { what, path, source } of inputs) {
    yield* offer(what, path, source);
    const info = yield* fs.stat(source).pipe(Effect.result);
    if (what === ".dockerignore" && Result.isFailure(info)) {
      if (info.failure instanceof FileNotFoundError) continue;
      // Listing a folder can succeed even when the user cannot search it.
      if (!has(".dockerignore")) return unreadable;
    }
    if (Result.isSuccess(info) && info.success.isFile) {
      const opened = yield* Stream.runHead(fs.read(source)).pipe(Effect.result);
      if (Result.isSuccess(opened)) continue;
    }
    if (what === "Dockerfile")
      return buildIssue(
        path,
        "build.dockerfile-unreadable",
        `The Dockerfile for service ${name}, ${source}, ${Result.isFailure(info) && info.failure instanceof FileNotFoundError ? "doesn't exist" : "can't be read"}.`,
        "Create a readable Dockerfile at that path, or set build.dockerfile to one in the build folder.",
      );
    return buildIssue(
      path,
      "build.dockerignore-unreadable",
      `The .dockerignore for service ${name}, ${source}, can't be read.`,
      "Make .dockerignore a readable file or remove it if you don't need it.",
    );
  }
  return undefined;
});
