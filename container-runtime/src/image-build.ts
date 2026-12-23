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
import { derivedStepsMayTouchVolume, derivedStepsTouchVolumes } from "./image-build-volume.ts";

export { buildContextContentDigest, packBuildContext } from "./build-context.ts";
export type {
  ContainerBuildHttpRequest,
  ContainerBuildHttpResponse,
  ContainerBuildOptions,
} from "./image-build-http.ts";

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

const dockerfileForDerivedBuild = Effect.fnUntraced(function* (
  input: DerivedDockerfileInput,
): Effect.fn.Return<string, ProviderInternalError> {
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
  return [...instructions, ""].join("\n");
});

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
  buildKit = false,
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
  // Only a Docker derived build writing under an inherited VOLUME opts into
  // BuildKit, which keeps those writes; every other build keeps the classic
  // request and response framing byte-identical.
  if (buildKit) params.set("version", "2");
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
  // Docker's classic builder discards derived-step writes under a VOLUME the
  // base image declares; BuildKit keeps them. Only Docker builds whose steps
  // name an absolute path need the base image's VOLUME paths read at all, and
  // only a step touching one switches framing. Podman keeps the writes and
  // its requests stay untouched.
  const mayTouchVolume = options.engine === "docker" && steps.length > 0 && derivedStepsMayTouchVolume(steps);
  const inspectBase = (baseRef: string) =>
    inspectInheritedImageConfig({ baseRef, providerId: options.providerId, request }).pipe(
      Effect.flatMap((config) =>
        needsInheritedUser
          ? validateDockerfileUser(
              config.user === undefined || config.user === "" ? "root" : config.user,
              "inherited image user",
              options.providerId,
            ).pipe(Effect.map((user) => ({ user, volumes: config.volumes })))
          : Effect.succeed({ user: "root", volumes: config.volumes }),
      ),
    );
  const derivedBuild = Effect.fnUntraced(function* (
    baseRef: string,
    inheritedUser: string,
    volumes: ReadonlyArray<string>,
  ) {
    const dockerfile = yield* dockerfileForDerivedBuild({
      providerId: options.providerId,
      baseRef,
      steps,
      inheritedUser,
      finalUser: service.user ?? inheritedUser,
    });
    const entries: ReadonlyArray<BuildContextEntry> = [
      { kind: "file", name: "Dockerfile", mode: 0o644, content: tarText(dockerfile) },
      ...derivedEntries,
    ];
    return yield* requestContainerBuild({
      request,
      ...streamOptions,
      options,
      ...outputOptions,
      path: buildPath(
        input,
        tag,
        true,
        options.engine === "docker" && derivedStepsTouchVolumes(steps, volumes),
      ),
      tag,
      stdin: tarStream(entries),
      secretValues,
      proxyUrls,
    });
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
      const config =
        needsInheritedUser || mayTouchVolume
          ? yield* inspectBase(baseRef)
          : { user: "root", volumes: [] as ReadonlyArray<string> };
      digest = (yield* derivedBuild(baseRef, config.user, config.volumes)).digest;
    }
  } else if (artifact?.kind === "ref" && steps.length > 0) {
    const resolvedRef = resolvedBaseRef(artifact);
    let baseRef = resolvedRef;
    let inheritedUser = "root";
    let volumes: ReadonlyArray<string> = [];
    const probeBase = Effect.fnUntraced(function* () {
      const baseDockerfile = yield* dockerfileForDerivedBuild({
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
          { kind: "file", name: "Dockerfile", mode: 0o644, content: tarText(baseDockerfile) },
        ]),
        secretValues,
        proxyUrls,
      });
      return yield* requireBuildId(base, options.providerId);
    });
    if (needsInheritedUser) {
      baseRef = yield* probeBase();
      const config = yield* inspectBase(baseRef);
      inheritedUser = config.user;
      volumes = config.volumes;
    } else if (mayTouchVolume) {
      // The referenced base may not be pulled yet, so its VOLUME paths cannot
      // always be read directly; a missing image falls back to the FROM-only
      // probe, which pulls it, and reads the config from the built base id.
      const config = yield* inspectBase(baseRef).pipe(
        Effect.catch((cause) =>
          cause instanceof ProviderUnavailableError &&
          Predicate.isObject(cause.details) &&
          cause.details.status === 404
            ? probeBase().pipe(
                Effect.flatMap((probedRef) =>
                  inspectBase(probedRef).pipe(Effect.map((probed) => ({ ...probed, probedRef }))),
                ),
              )
            : Effect.fail(cause),
        ),
      );
      if ("probedRef" in config) baseRef = config.probedRef;
      volumes = config.volumes;
    }
    digest = (yield* derivedBuild(baseRef, inheritedUser, volumes)).digest;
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
