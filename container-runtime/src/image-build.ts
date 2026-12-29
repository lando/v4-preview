import { posix } from "node:path";
import { collectProxyUrls } from "@lando/redaction/plan-values";
import { type ArtifactBuildError, ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { proxyVariables } from "@lando/sdk/network-trust";
import type { ServicePlan } from "@lando/sdk/schema";
import { isSecretEnvName, isTokenCountField } from "@lando/sdk/secrets";
import type { ArtifactBuildRequest, ProviderArtifactRef, ResolvedBuildSecret } from "@lando/sdk/services";
import { Effect } from "effect";

import { type BuildContextEntry, packBuildContext, tarStream, tarText } from "./build-context.ts";
import { defaultDockerfile, dockerFrontendRelease, syntaxFrontend } from "./dockerfile-frontend.ts";
import { refusedVolume, tagBuildBase, volumeDirectories, withBuildBaseName } from "./image-build-base.ts";
import { type PreparedBuildStep, copyInstructions, prepareDerivedBuild } from "./image-build-ca.ts";
import { type ContainerBuildOptions, requestContainerBuild } from "./image-build-http.ts";
import { type BuildSecretUpload, prepareBuildSecrets, secretMounts } from "./image-build-secrets.ts";
import { withBuildSession } from "./image-build-session.ts";
import { validateDockerfileUser } from "./image-build-user.ts";
import { type ImageConfig, inspectImageConfig } from "./image-config.ts";

export { buildContextContentDigest, packBuildContext } from "./build-context.ts";
export { BUILT_ARTIFACT_PREFIX, BUILT_ARTIFACT_STORE_LABEL, isBuildBaseRef } from "./image-build-base.ts";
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
  /** Instructions Lando needs before the steps, which build output does not show. */
  readonly setup?: ReadonlyArray<string>;
  readonly secrets: ReadonlyArray<ResolvedBuildSecret>;
};

const dockerfileForDerivedBuild = Effect.fnUntraced(function* (
  input: DerivedDockerfileInput,
): Effect.fn.Return<string, ProviderInternalError> {
  yield* validateDockerfileToken(input.baseRef, "Base image reference", input.providerId);
  const instructions = [`FROM ${input.baseRef}`, ...(input.setup ?? [])];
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

type BuildKitQuery = {
  readonly session?: string;
  /** BuildKit ignores a local base of another platform and asks a registry for it instead. */
  readonly platform?: string;
  /** Dockerfile frontend that replaces the one the Dockerfile or its build arguments name. */
  readonly frontend?: string;
};

/**
 * Build args for one build. The proxy travels as the engine's predefined proxy args: they reach every
 * RUN but stay out of image history, config, and the layer cache key. An authored proxy arg wins, for
 * the author's Dockerfile and for the steps Lando adds on top of it.
 */
const buildArgs = (
  input: ArtifactBuildRequest,
  derived: boolean,
  frontend: string | undefined,
): Readonly<Record<string, string>> => {
  const artifact = input.plan.services[input.service]?.artifact;
  const authored = artifact?.kind === "build" ? (artifact.args ?? {}) : {};
  const authoredProxy = Object.entries(authored).filter(([name]) => PROXY_ARGS.has(name.toLowerCase()));
  return {
    ...(input.proxy === undefined ? {} : proxyVariables(input.proxy, Object.keys(authored))),
    ...(derived ? Object.fromEntries(authoredProxy) : authored),
    ...(frontend === undefined ? {} : { BUILDKIT_SYNTAX: frontend }),
  };
};

const buildPath = (
  input: ArtifactBuildRequest,
  tag: string | undefined,
  /** The authored Dockerfile, or nothing for the one Lando writes to run its own steps. */
  authored: string | undefined,
  buildKit?: BuildKitQuery,
  secrets?: BuildSecretUpload,
): `/${string}` => {
  const params = new URLSearchParams();
  if (tag !== undefined) params.set("t", tag);
  const derived = authored === undefined;
  if (!derived || tag !== undefined) params.set("labels", JSON.stringify(input.labels));
  const artifact = input.plan.services[input.service]?.artifact;
  params.set("dockerfile", authored ?? "Dockerfile");
  if (!derived && artifact?.kind === "build" && artifact.target !== undefined)
    params.set("target", artifact.target);
  const args = buildArgs(input, derived, buildKit?.frontend);
  if (Object.keys(args).length > 0) params.set("buildargs", JSON.stringify(args));
  // Buildah keeps mounted stage containers after FROM-only, failed, or interrupted builds without forcerm.
  params.set("forcerm", "true");
  if (buildKit !== undefined) {
    params.set("version", "2");
    if (buildKit.session !== undefined) params.set("session", buildKit.session);
    if (buildKit.platform !== undefined) params.set("platform", buildKit.platform);
  }
  if (secrets !== undefined) {
    params.set("secrets", JSON.stringify(secrets.sources));
    // Buildah's layer cache ignores secret content, so a cached layer could hold what another secret made.
    params.set("nocache", "true");
  }
  return `/build?${params.toString()}`;
};

const platformOf = ({ platform }: ImageConfig): Pick<BuildKitQuery, "platform"> =>
  platform === undefined ? {} : { platform };

/**
 * Docker 26 and older hand an uploaded context to a frontend once, and newer releases of Docker's own
 * frontend ask for it twice. Release 1.10 is the newest that works on all of them.
 */
const SINGLE_READ_RELEASE = "1.10";
const CONTEXT_READ_TWICE = /build-context-\w+": context not found/u;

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
      ? Object.entries(artifact.args).flatMap(([name, value]) =>
          isSecretEnvName(name) && !isTokenCountField(name, value) ? [value] : [],
        )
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
  const inspectBase = (baseRef: string) =>
    inspectImageConfig({ baseRef, providerId: options.providerId, request, subject: "inherited image" });
  const onDocker = options.engine === "docker";
  const buildDerived = Effect.fnUntraced(function* (
    baseRef: string,
    config: ImageConfig | undefined,
    buildKit?: BuildKitQuery,
  ) {
    const inheritedUser = needsInheritedUser
      ? yield* validateDockerfileUser(config?.user || "root", "inherited image user", options.providerId)
      : "root";
    const buildWith = Effect.fnUntraced(function* (
      volumes: ReadonlyArray<string>,
      onInstructionFailed: (text: string) => void,
    ) {
      const directories = volumeDirectories(volumes);
      const dockerfile = yield* dockerfileForDerivedBuild({
        providerId: options.providerId,
        baseRef,
        steps,
        inheritedUser,
        finalUser: service.user ?? inheritedUser,
        setup: directories.instructions,
        secrets: input.secrets ?? [],
      });
      const upload = stepSecrets();
      const entries: ReadonlyArray<BuildContextEntry> = [
        { kind: "file", name: "Dockerfile", mode: 0o644, content: tarText(dockerfile) },
        ...directories.entries,
        ...derivedEntries,
        ...(upload?.entries ?? []),
      ];
      return (yield* requestContainerBuild({
        request,
        ...streamOptions,
        options,
        ...outputOptions,
        path: buildPath(input, tag, undefined, buildKit, upload),
        tag,
        ownInstructions: dockerfile
          .split("\n")
          .slice(1 + directories.instructions.length)
          .filter((line) => /^(?:COPY|RUN) /u.test(line)),
        onInstructionFailed,
        stdin: tarStream(entries),
        secretValues,
        wholeTokenValues,
        proxyUrls,
      })).digest;
    });
    const buildFrom = (volumes: ReadonlyArray<string>): ReturnType<typeof buildWith> => {
      let failed: string | undefined;
      return buildWith(volumes, (text) => {
        failed = text;
      }).pipe(
        Effect.catchTag("ArtifactBuildError", (error) => {
          const refused = refusedVolume(volumes, failed, error.message);
          return refused === undefined
            ? Effect.fail(error)
            : buildFrom(volumes.filter((path) => path !== refused));
        }),
      );
    };
    return yield* buildFrom(onDocker ? (config?.volumes ?? []) : []);
  });
  const withSession = <A, E, R>(use: (session: BuildKitQuery) => Effect.Effect<A, E, R>) =>
    options.api.stream === undefined
      ? use({})
      : withBuildSession({ providerId: options.providerId, stream: options.api.stream }, (session) =>
          use({ session }),
        );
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
    const context: ReadonlyArray<BuildContextEntry> =
      artifact.specInline === undefined
        ? packed.entries
        : [
            ...packed.entries.filter((entry) => entry.name !== INLINE_DOCKERFILE_NAME),
            {
              kind: "file",
              name: INLINE_DOCKERFILE_NAME,
              mode: 0o644,
              content: tarText(artifact.specInline),
            },
          ];
    const dockerfileName =
      artifact.specInline === undefined
        ? (artifact.spec ?? defaultDockerfile((name) => context.some((entry) => entry.name === name)))
        : INLINE_DOCKERFILE_NAME;
    const buildAuthored = (baseTag: string | undefined, buildKit?: BuildKitQuery) => {
      const upload = secrets.upload();
      return requestContainerBuild({
        request,
        ...streamOptions,
        options,
        ...outputOptions,
        path: buildPath(input, baseTag, dockerfileName, buildKit, upload),
        ...(baseTag === undefined ? {} : { tag: baseTag }),
        stdin: tarStream([...context, ...(upload?.entries ?? [])]),
        secretValues,
        wholeTokenValues,
        proxyUrls,
      });
    };
    const authoredFrontend = () => {
      // BuildKit runs the first word of this argument instead of what the Dockerfile names.
      const argument = artifact.args?.BUILDKIT_SYNTAX;
      if (argument !== undefined) return argument.trim().split(" ", 1)[0];
      const dockerfile = context.find((entry) => entry.name === posix.normalize(dockerfileName));
      if (dockerfile?.kind !== "file") return undefined;
      return syntaxFrontend(new TextDecoder().decode(dockerfile.content));
    };
    const singleReadFrontend = () => {
      const frontend = authoredFrontend();
      return frontend === undefined ? undefined : dockerFrontendRelease(frontend, SINGLE_READ_RELEASE);
    };
    const buildAuthoredWithBuildKit = (baseTag: string, buildKit: BuildKitQuery) =>
      buildAuthored(baseTag, buildKit).pipe(
        Effect.catchTag("ArtifactBuildError", (error) => {
          const frontend = CONTEXT_READ_TWICE.test(error.message) ? singleReadFrontend() : undefined;
          return frontend === undefined
            ? Effect.fail(error)
            : buildAuthored(baseTag, { ...buildKit, frontend });
        }),
      );
    if (onDocker) {
      digest = yield* withSession((session) =>
        steps.length === 0
          ? buildAuthoredWithBuildKit(tag, session).pipe(Effect.map((built) => built.digest))
          : withBuildBaseName({ request, repository: tag, shared: false }, (name) =>
              Effect.gen(function* () {
                yield* buildAuthoredWithBuildKit(name, session);
                const config = yield* inspectBase(name);
                return yield* buildDerived(name, config, { ...session, ...platformOf(config) });
              }),
            ),
      );
    } else {
      const base = yield* buildAuthored(steps.length === 0 ? tag : undefined);
      digest = base.digest;
      if (steps.length > 0) {
        const baseRef = yield* requireBuildId(base, options.providerId);
        digest = yield* buildDerived(baseRef, needsInheritedUser ? yield* inspectBase(baseRef) : undefined);
      }
    }
  } else if (artifact?.kind === "ref" && steps.length > 0) {
    const resolvedRef = resolvedBaseRef(artifact);
    if (onDocker) {
      const config = yield* inspectBase(resolvedRef);
      digest = yield* withSession((session) =>
        withBuildBaseName({ request, repository: tag, shared: true }, (name) =>
          tagBuildBase({ providerId: options.providerId, request, baseRef: resolvedRef, name }).pipe(
            Effect.andThen(buildDerived(name, config, { ...session, ...platformOf(config) })),
          ),
        ),
      );
    } else if (needsInheritedUser) {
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
        path: buildPath(input, undefined, undefined),
        stdin: tarStream([
          { kind: "file", name: "Dockerfile", mode: 0o644, content: tarText(baseDockerfile) },
        ]),
        secretValues,
        wholeTokenValues,
        proxyUrls,
      });
      const baseRef = yield* requireBuildId(base, options.providerId);
      digest = yield* buildDerived(baseRef, yield* inspectBase(baseRef));
    } else {
      digest = yield* buildDerived(resolvedRef, undefined);
    }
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
