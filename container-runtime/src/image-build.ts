import { collectProxyUrls } from "@lando/redaction/plan-values";
import { type ArtifactBuildError, ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import type { ServicePlan } from "@lando/sdk/schema";
import { isSecretEnvName } from "@lando/sdk/secrets";
import type { ArtifactBuildRequest, ProviderArtifactRef } from "@lando/sdk/services";
import { Effect, Predicate } from "effect";

import { type BuildContextEntry, packBuildContext, tarStream, tarText } from "./build-context.ts";
import { type PreparedBuildStep, copyInstructions, prepareDerivedBuild } from "./image-build-ca.ts";
import { type ContainerBuildOptions, requestContainerBuild } from "./image-build-http.ts";
import { inspectInheritedImageConfig, validateDockerfileUser } from "./image-build-user.ts";
import { volumeDirectories, withNamedBuildBase } from "./image-build-volume.ts";
import type { ImageConfig } from "./image-config.ts";

export { buildContextContentDigest, packBuildContext } from "./build-context.ts";
export type {
  ContainerBuildHttpRequest,
  ContainerBuildHttpResponse,
  ContainerBuildOptions,
} from "./image-build-http.ts";
export { isBuildBaseRef } from "./image-build-volume.ts";

const INLINE_DOCKERFILE_NAME = ".lando.Dockerfile.inline";

const isControlCharacterCode = (code: number): boolean => code < 32 || code === 127;

const hasControlCharacters = (value: string): boolean =>
  Array.from(value).some((char) => isControlCharacterCode(char.charCodeAt(0)));

const validateDockerfileToken = (value: string, field: string, providerId: string) =>
  hasControlCharacters(value)
    ? Effect.fail(
        new ProviderInternalError({
          providerId,
          operation: "buildArtifact",
          message: `${field} cannot contain CR, LF, or control characters.`,
          remediation:
            "Re-run the command after checking provider logs; if it persists, report the internal provider error.",
        }),
      )
    : Effect.void;

const runInstruction = (command: string | ReadonlyArray<string>, providerId: string) =>
  typeof command === "string"
    ? validateDockerfileToken(command, "Build step shell command", providerId).pipe(
        Effect.as(`RUN ${command}`),
      )
    : Effect.forEach(
        command,
        (part) =>
          part.includes("\0")
            ? Effect.fail(
                new ProviderInternalError({
                  providerId,
                  operation: "buildArtifact",
                  message: "Build step argv token cannot contain NUL.",
                  remediation:
                    "Re-run the command after checking provider logs; if it persists, report the internal provider error.",
                }),
              )
            : Effect.void,
        { discard: true },
      ).pipe(Effect.as(`RUN ${JSON.stringify(command)}`));

type DerivedDockerfileInput = {
  readonly providerId: string;
  readonly baseRef: string;
  readonly steps: ReadonlyArray<PreparedBuildStep>;
  readonly inheritedUser: string;
  readonly finalUser: string;
};

const derivedInstructions = Effect.fnUntraced(function* (
  input: DerivedDockerfileInput,
): Effect.fn.Return<ReadonlyArray<string>, ProviderInternalError> {
  yield* validateDockerfileToken(input.baseRef, "Base image reference", input.providerId);
  const instructions = [`FROM ${input.baseRef}`];
  let active = input.inheritedUser;
  for (const step of input.steps) {
    const target = step.user ?? input.finalUser;
    if (target !== active) {
      instructions.push(`USER ${target}`);
      active = target;
    }
    instructions.push(...copyInstructions(step), yield* runInstruction(step.command, input.providerId));
  }
  if (active !== input.finalUser) instructions.push(`USER ${input.finalUser}`);
  return instructions;
});

const dockerfileText = (instructions: ReadonlyArray<string>) => tarText([...instructions, ""].join("\n"));

export const BUILT_ARTIFACT_PREFIX = "lando-build-";
export const BUILT_ARTIFACT_STORE_LABEL = "dev.lando.build-store";

const requireBuildId = (result: { readonly id?: string }, providerId: string) =>
  result.id === undefined
    ? Effect.fail(
        new ProviderInternalError({
          providerId,
          operation: "buildArtifact",
          message: "Image build did not report aux.ID; the derived build requires its base image ID.",
          remediation:
            "Re-run the command after checking provider logs; if it persists, report the internal provider error.",
        }),
      )
    : Effect.succeed(result.id);

const resolvedBaseRef = (artifact: Extract<ServicePlan["artifact"], { readonly kind: "ref" }>): string =>
  artifact.digest === undefined || artifact.ref.includes("@")
    ? artifact.ref
    : `${artifact.ref}@${artifact.digest}`;

const buildPath = (
  input: ArtifactBuildRequest,
  tag: string | undefined,
  derived: boolean,
  buildKit?: Pick<ImageConfig, "platform">,
): `/${string}` => {
  const params = new URLSearchParams();
  if (tag !== undefined) params.set("t", tag);
  if (!derived || tag !== undefined) params.set("labels", JSON.stringify(input.labels));
  const artifact = input.plan.services[input.service]?.artifact;
  if (!derived && artifact?.kind === "build") {
    params.set(
      "dockerfile",
      artifact.specInline !== undefined ? INLINE_DOCKERFILE_NAME : (artifact.spec ?? "Dockerfile"),
    );
    if (artifact.args !== undefined) params.set("buildargs", JSON.stringify(artifact.args));
    if (artifact.target !== undefined) params.set("target", artifact.target);
  } else {
    params.set("dockerfile", "Dockerfile");
  }
  // Buildah keeps mounted stage containers after FROM-only, failed, or interrupted builds without forcerm.
  params.set("forcerm", "true");
  if (buildKit !== undefined) {
    params.set("version", "2");
    // BuildKit ignores a local base of another platform and asks a registry for it instead.
    if (buildKit.platform !== undefined) params.set("platform", buildKit.platform);
  }
  return `/build?${params.toString()}`;
};

export const buildContainerArtifact = Effect.fn("RuntimeProvider.build")(function* (
  input: ArtifactBuildRequest,
  options: ContainerBuildOptions,
): Effect.fn.Return<
  ProviderArtifactRef,
  ArtifactBuildError | ProviderUnavailableError | ProviderInternalError
> {
  const request = options.api.request;
  if (request === undefined) {
    return yield* Effect.fail(
      new ProviderUnavailableError({
        providerId: options.providerId,
        operation: "buildArtifact",
        message: `${options.providerId} buildArtifact requires a container API request client.`,
        remediation:
          "Install or start the selected runtime provider and confirm it can perform `buildArtifact`.",
      }),
    );
  }
  const service = input.plan.services[input.service];
  if (service === undefined) {
    return yield* Effect.fail(
      new ProviderInternalError({
        providerId: options.providerId,
        operation: "buildArtifact",
        message: `Service ${input.service} is not present in the app plan.`,
        remediation:
          "Re-run the command after checking provider logs; if it persists, report the internal provider error.",
      }),
    );
  }
  const artifact = service.artifact;
  if (service.user !== undefined) {
    yield* validateDockerfileUser(service.user, "final service user", options.providerId);
  }
  const { steps, entries: derivedEntries } = yield* prepareDerivedBuild(service, options.providerId, input);
  const needsInheritedUser = service.user !== undefined || steps.some((step) => step.user !== undefined);
  const tag = input.ref;
  let digest: string | undefined;
  // Ordinary build args are public and often short ("1", "22"); treating one as a secret would blank
  // every error that happens to contain it.
  const secretValues =
    artifact?.kind === "build" && artifact.args !== undefined
      ? Object.entries(artifact.args).flatMap(([name, value]) => (isSecretEnvName(name) ? [value] : []))
      : [];
  // Proxy args carry userinfo the daemon may echo; a proxy under any other key is still a credential.
  const proxyUrls = artifact?.kind === "build" ? collectProxyUrls(artifact.args) : [];
  const streamOptions = options.api.stream === undefined ? {} : { stream: options.api.stream };
  const outputOptions = input.onOutput === undefined ? {} : { onOutput: input.onOutput };
  const onDocker = options.engine === "docker";
  const readsBaseConfig = needsInheritedUser || onDocker;
  const inspectBase = (baseRef: string) =>
    inspectInheritedImageConfig({ baseRef, providerId: options.providerId, request });
  const derivedBuild = Effect.fnUntraced(function* (baseRef: string, config: ImageConfig | undefined) {
    const inheritedUser = needsInheritedUser
      ? yield* validateDockerfileUser(config?.user || "root", "inherited image user", options.providerId)
      : "root";
    const build = Effect.fnUntraced(function* (from: string, buildKit?: ImageConfig) {
      const [base = "", ...instructions] = yield* derivedInstructions({
        providerId: options.providerId,
        baseRef: from,
        steps,
        inheritedUser,
        finalUser: service.user ?? inheritedUser,
      });
      const directories = volumeDirectories(buildKit?.volumes ?? []);
      const entries: ReadonlyArray<BuildContextEntry> = [
        {
          kind: "file",
          name: "Dockerfile",
          mode: 0o644,
          content: dockerfileText([base, ...directories.instructions, ...instructions]),
        },
        ...directories.entries,
        ...derivedEntries,
      ];
      return yield* requestContainerBuild({
        request,
        ...streamOptions,
        options,
        ...outputOptions,
        path: buildPath(input, tag, true, buildKit),
        tag,
        instructions: instructions.filter((instruction) => /^(?:COPY|RUN) /u.test(instruction)),
        stdin: tarStream(entries),
        secretValues,
        proxyUrls,
      });
    });
    // Docker's classic builder silently discards what a step writes under a VOLUME the base image
    // declares. BuildKit and Buildah keep it. Which paths a step writes cannot be read from its
    // command, so any declared VOLUME selects BuildKit.
    return onDocker && config?.declaresVolume
      ? yield* withNamedBuildBase(
          { providerId: options.providerId, request, baseRef, repository: tag },
          (name) => build(name, config),
        )
      : yield* build(baseRef);
  });
  if (artifact?.kind === "build") {
    const packed = yield* Effect.tryPromise({
      try: () => packBuildContext(artifact.context),
      catch: (cause) =>
        new ProviderInternalError({
          providerId: options.providerId,
          operation: "buildArtifact",
          message: "Unable to read artifact build context.",
          cause,
          remediation:
            "Re-run the command after checking provider logs; if it persists, report the internal provider error.",
        }),
    });
    const stdin =
      artifact.specInline === undefined
        ? packed.tar
        : tarStream([
            ...packed.entries.filter((entry) => entry.name !== INLINE_DOCKERFILE_NAME),
            {
              kind: "file",
              name: INLINE_DOCKERFILE_NAME,
              mode: 0o644,
              content: tarText(artifact.specInline),
            },
          ]);
    const baseTag = steps.length === 0 ? tag : undefined;
    const base = yield* requestContainerBuild({
      request,
      ...streamOptions,
      options,
      ...outputOptions,
      path: buildPath(input, baseTag, false),
      ...(baseTag === undefined ? {} : { tag: baseTag }),
      stdin,
      secretValues,
      proxyUrls,
    });
    digest = base.digest;
    if (steps.length > 0) {
      const baseRef = yield* requireBuildId(base, options.providerId);
      const config = readsBaseConfig ? yield* inspectBase(baseRef) : undefined;
      digest = (yield* derivedBuild(baseRef, config)).digest;
    }
  } else if (artifact?.kind === "ref" && steps.length > 0) {
    const resolvedRef = resolvedBaseRef(artifact);
    const probeAndInspect = Effect.fnUntraced(function* () {
      const instructions = yield* derivedInstructions({
        providerId: options.providerId,
        baseRef: resolvedRef,
        steps: [],
        inheritedUser: "root",
        finalUser: "root",
      });
      // FROM-only output lists every tag sharing the image, so it is not forwarded.
      const base = yield* requestContainerBuild({
        request,
        ...streamOptions,
        options,
        path: buildPath(input, undefined, true),
        stdin: tarStream([
          { kind: "file", name: "Dockerfile", mode: 0o644, content: dockerfileText(instructions) },
        ]),
        secretValues,
        proxyUrls,
      });
      const baseRef = yield* requireBuildId(base, options.providerId);
      return { baseRef, config: yield* inspectBase(baseRef) };
    });
    const inspectReferenced = Effect.fnUntraced(function* () {
      return yield* inspectBase(resolvedRef).pipe(
        Effect.map((config) => ({ baseRef: resolvedRef, config })),
        // A base that is not pulled yet has nothing to inspect; the FROM-only probe pulls it.
        Effect.catch((cause) =>
          cause instanceof ProviderUnavailableError &&
          Predicate.isObject(cause.details) &&
          cause.details.status === 404
            ? probeAndInspect()
            : Effect.fail(cause),
        ),
      );
    });
    const base = needsInheritedUser
      ? yield* probeAndInspect()
      : onDocker
        ? yield* inspectReferenced()
        : { baseRef: resolvedRef, config: undefined };
    digest = (yield* derivedBuild(base.baseRef, base.config)).digest;
  } else {
    return yield* Effect.fail(
      new ProviderInternalError({
        providerId: options.providerId,
        operation: "buildArtifact",
        message: `Service ${input.service} has no artifact build inputs.`,
        remediation:
          "Re-run the command after checking provider logs; if it persists, report the internal provider error.",
      }),
    );
  }
  return { providerId: input.plan.provider, ref: tag, ...(digest === undefined ? {} : { digest }) };
});
