import { collectProxyUrls } from "@lando/redaction/plan-values";
import { type ArtifactBuildError, ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { proxyVariables } from "@lando/sdk/network-trust";
import type { ServicePlan } from "@lando/sdk/schema";
import { isSecretEnvName } from "@lando/sdk/secrets";
import type { ArtifactBuildRequest, ProviderArtifactRef, ResolvedBuildSecret } from "@lando/sdk/services";
import { Effect } from "effect";

import { type BuildContextEntry, packBuildContext, tarStream, tarText } from "./build-context.ts";
import { type PreparedBuildStep, copyInstructions, prepareDerivedBuild } from "./image-build-ca.ts";
import { type ContainerBuildOptions, requestContainerBuild } from "./image-build-http.ts";
import { type BuildSecretUpload, prepareBuildSecrets, secretMounts } from "./image-build-secrets.ts";
import { inspectInheritedImageUser, validateDockerfileUser } from "./image-build-user.ts";

export { buildContextContentDigest, packBuildContext } from "./build-context.ts";
export type {
  ContainerBuildHttpRequest,
  ContainerBuildHttpResponse,
  ContainerBuildOptions,
} from "./image-build-http.ts";

const PROXY_ARGS: ReadonlySet<string> = new Set(["http_proxy", "https_proxy", "all_proxy", "no_proxy"]);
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

const runInstruction = (
  command: string | ReadonlyArray<string>,
  providerId: string,
  mounts: ReadonlyArray<string>,
) =>
  typeof command === "string"
    ? validateDockerfileToken(command, "Build step shell command", providerId).pipe(
        Effect.as(["RUN", ...mounts, command].join(" ")),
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
      ).pipe(Effect.as(["RUN", ...mounts, JSON.stringify(command)].join(" ")));

type DerivedDockerfileInput = {
  readonly providerId: string;
  readonly baseRef: string;
  readonly steps: ReadonlyArray<PreparedBuildStep>;
  readonly inheritedUser: string;
  readonly finalUser: string;
  readonly secrets: ReadonlyArray<ResolvedBuildSecret>;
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
    const mounts = step.authored ? secretMounts(input.secrets) : [];
    instructions.push(
      ...copyInstructions(step),
      yield* runInstruction(step.command, input.providerId, mounts),
    );
    // An ARG reaches every later RUN without being saved in the image.
    for (const [name, value] of Object.entries(step.laterStepEnvironment)) {
      instructions.push(`ARG ${name}=${value}`);
    }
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

/**
 * Build args for one build. The proxy travels as the engine's predefined proxy args: they reach every
 * RUN but stay out of image history, config, and the layer cache key. An authored proxy arg wins, for
 * the author's Dockerfile and for the steps Lando adds on top of it.
 */
const buildArgs = (input: ArtifactBuildRequest, derived: boolean): Readonly<Record<string, string>> => {
  const artifact = input.plan.services[input.service]?.artifact;
  const authored = artifact?.kind === "build" ? (artifact.args ?? {}) : {};
  const authoredProxy = Object.entries(authored).filter(([name]) => PROXY_ARGS.has(name.toLowerCase()));
  return {
    ...(input.proxy === undefined ? {} : proxyVariables(input.proxy, Object.keys(authored))),
    ...(derived ? Object.fromEntries(authoredProxy) : authored),
  };
};

const buildPath = (
  input: ArtifactBuildRequest,
  tag: string | undefined,
  derived: boolean,
  secrets?: BuildSecretUpload,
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
    if (artifact.target !== undefined) params.set("target", artifact.target);
  } else {
    params.set("dockerfile", "Dockerfile");
  }
  const args = buildArgs(input, derived);
  if (Object.keys(args).length > 0) params.set("buildargs", JSON.stringify(args));
  // Buildah keeps mounted stage containers after FROM-only, failed, or interrupted builds without forcerm.
  params.set("forcerm", "true");
  if (secrets !== undefined) {
    params.set("secrets", JSON.stringify(secrets.sources));
    // Buildah's layer cache ignores secret content, so a cached layer could hold what another secret made.
    params.set("nocache", "true");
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
  const secrets = yield* prepareBuildSecrets(service, input.secrets ?? [], options);
  const stepSecrets = steps.some((step) => step.authored) ? secrets.upload : () => undefined;
  const needsInheritedUser = service.user !== undefined || steps.some((step) => step.user !== undefined);
  const tag = input.ref;
  let digest: string | undefined;
  // Ordinary build args are public and often short ("1", "22"); treating one as a secret would blank
  // every error that happens to contain it.
  const secretValues = [
    ...secrets.redaction.substring,
    ...(artifact?.kind === "build" && artifact.args !== undefined
      ? Object.entries(artifact.args).flatMap(([name, value]) => (isSecretEnvName(name) ? [value] : []))
      : []),
  ];
  const wholeTokenValues = secrets.redaction.wholeToken;
  // Proxy args carry userinfo the daemon may echo; a proxy under any other key is still a credential.
  const proxyUrls = [
    ...(artifact?.kind === "build" ? collectProxyUrls(artifact.args) : []),
    ...[input.proxy?.http, input.proxy?.https].filter((url) => url !== undefined),
  ];
  const streamOptions = options.api.stream === undefined ? {} : { stream: options.api.stream };
  const outputOptions = input.onOutput === undefined ? {} : { onOutput: input.onOutput };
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
    const upload = secrets.upload();
    const stdin =
      artifact.specInline === undefined && upload === undefined
        ? packed.tar
        : tarStream([
            ...packed.entries.filter(
              (entry) => artifact.specInline === undefined || entry.name !== INLINE_DOCKERFILE_NAME,
            ),
            ...(artifact.specInline === undefined
              ? []
              : [
                  {
                    kind: "file" as const,
                    name: INLINE_DOCKERFILE_NAME,
                    mode: 0o644,
                    content: tarText(artifact.specInline),
                  },
                ]),
            ...(upload?.entries ?? []),
          ]);
    const baseTag = steps.length === 0 ? tag : undefined;
    const base = yield* requestContainerBuild({
      request,
      ...streamOptions,
      options,
      ...outputOptions,
      path: buildPath(input, baseTag, false, upload),
      ...(baseTag === undefined ? {} : { tag: baseTag }),
      stdin,
      secretValues,
      wholeTokenValues,
      proxyUrls,
    });
    digest = base.digest;
    if (steps.length > 0) {
      const baseRef = yield* requireBuildId(base, options.providerId);
      const inheritedUser = needsInheritedUser
        ? yield* inspectInheritedImageUser({ baseRef, providerId: options.providerId, request })
        : "root";
      const dockerfile = yield* dockerfileForDerivedBuild({
        providerId: options.providerId,
        baseRef,
        steps,
        inheritedUser,
        finalUser: service.user ?? inheritedUser,
        secrets: input.secrets ?? [],
      });
      const upload = stepSecrets();
      const entries: ReadonlyArray<BuildContextEntry> = [
        { kind: "file", name: "Dockerfile", mode: 0o644, content: tarText(dockerfile) },
        ...derivedEntries,
        ...(upload?.entries ?? []),
      ];
      digest = (yield* requestContainerBuild({
        request,
        ...streamOptions,
        options,
        ...outputOptions,
        path: buildPath(input, tag, true, upload),
        tag,
        stdin: tarStream(entries),
        secretValues,
        wholeTokenValues,
        proxyUrls,
      })).digest;
    }
  } else if (artifact?.kind === "ref" && steps.length > 0) {
    const resolvedRef = resolvedBaseRef(artifact);
    let baseRef = resolvedRef;
    if (needsInheritedUser) {
      const baseDockerfile = yield* dockerfileForDerivedBuild({
        providerId: options.providerId,
        baseRef: resolvedRef,
        steps: [],
        inheritedUser: "root",
        finalUser: "root",
        secrets: [],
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
        wholeTokenValues,
        proxyUrls,
      });
      baseRef = yield* requireBuildId(base, options.providerId);
    }
    const inheritedUser = needsInheritedUser
      ? yield* inspectInheritedImageUser({ baseRef, providerId: options.providerId, request })
      : "root";
    const dockerfile = yield* dockerfileForDerivedBuild({
      providerId: options.providerId,
      baseRef,
      steps,
      inheritedUser,
      finalUser: service.user ?? inheritedUser,
      secrets: input.secrets ?? [],
    });
    const upload = stepSecrets();
    const entries: ReadonlyArray<BuildContextEntry> = [
      { kind: "file", name: "Dockerfile", mode: 0o644, content: tarText(dockerfile) },
      ...derivedEntries,
      ...(upload?.entries ?? []),
    ];
    digest = (yield* requestContainerBuild({
      request,
      ...streamOptions,
      options,
      ...outputOptions,
      path: buildPath(input, tag, true, upload),
      tag,
      stdin: tarStream(entries),
      secretValues,
      wholeTokenValues,
      proxyUrls,
    })).digest;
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
