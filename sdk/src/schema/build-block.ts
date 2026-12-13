import { Effect, Predicate, Schema, SchemaTransformation } from "effect";

import { ArtifactBuildScript, BuildScript } from "./artifacts.ts";
import { executionSiteKey } from "./execution-site.ts";
import { indexedPropertyNameCheck, propertyNameCheckedRecord } from "./property-name-check.ts";

const anti = Schema.optionalKey(Schema.Never);

const LandoBuildBlock = Schema.Struct({
  artifact: Schema.optionalKey(ArtifactBuildScript).annotate({
    description:
      "Build steps that produce or refresh the service image before the app is mounted; a string or list of shell steps.",
  }),
  app: Schema.optionalKey(BuildScript).annotate({
    description:
      "Build steps that run after the app mount is available inside the built image; a string or list of shell steps.",
  }),
  prepare: Schema.optionalKey(BuildScript).annotate({
    description:
      "Build steps that run once per build in a one-off job container with the service's image, mounts and environment, before the service starts; a string or list of shell steps.",
  }),
  context: anti,
  dockerfile: anti,
  dockerfileInline: anti,
  args: anti,
  target: anti,
});

const ComposeBuildBlock = Schema.Struct({
  context: Schema.String.annotate({
    description: "Build context directory relative to the app root; defaults to . when omitted on input.",
  }),
  dockerfile: Schema.optionalKey(Schema.String).annotate({
    description: "Path to a Dockerfile relative to the build context.",
  }),
  dockerfileInline: Schema.optionalKey(Schema.String).annotate({
    description: "Inline Dockerfile contents used instead of a context-relative Dockerfile.",
  }),
  args: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)).annotate({
    description: "Build-time ARG values as a map of names to strings.",
  }),
  target: Schema.optionalKey(Schema.String).annotate({
    description: "Target stage name for a multi-stage Dockerfile build.",
  }),
  artifact: LandoBuildBlock.fields.artifact,
  app: LandoBuildBlock.fields.app,
  prepare: LandoBuildBlock.fields.prepare,
});

const BuildBlockCanonical = Schema.Union([LandoBuildBlock, ComposeBuildBlock]);

const scriptFields = {
  artifact: executionSiteKey(Schema.optionalKey(ArtifactBuildScript), "build-artifact").annotate({
    description:
      "Build steps that produce or refresh the service image before the app is mounted; a string or list of shell steps.",
  }),
  app: executionSiteKey(Schema.optionalKey(BuildScript), "build-app").annotate({
    description:
      "Build steps that run after the app mount is available inside the built image; a string or list of shell steps.",
  }),
  prepare: executionSiteKey(Schema.optionalKey(BuildScript), "build-prepare").annotate({
    description:
      "Build steps that run once per build in a one-off job container with the service's image, mounts and environment, before the service starts; a string or list of shell steps.",
  }),
} as const;

const composeFields = {
  context: Schema.optionalKey(Schema.String).annotate({
    description: "Build context directory relative to the app root; defaults to . when omitted.",
  }),
  dockerfile: Schema.optionalKey(Schema.String).annotate({
    description: "Path to a Dockerfile relative to the build context.",
  }),
  dockerfile_inline: executionSiteKey(Schema.optionalKey(Schema.String), "build-dockerfile").annotate({
    description: "Inline Dockerfile contents used instead of a context-relative Dockerfile.",
  }),
  args: executionSiteKey(
    Schema.optionalKey(
      Schema.Union([
        Schema.Record(Schema.String, Schema.String),
        Schema.Array(
          Schema.String.check(
            Schema.isPattern(/^[^=]+=/u, { message: 'Use "KEY=value" with a nonempty build argument name.' }),
          ),
        ),
      ]),
    ),
    "build-arg",
  ).annotate({
    description:
      'Build-time ARG values as a name-to-string map or a list of "KEY=value" entries; canonicalized to a map.',
  }),
  target: Schema.optionalKey(Schema.String).annotate({
    description: "Target stage name for a multi-stage Dockerfile build.",
  }),
} as const;

const presence = Schema.makeFilter(
  (value: unknown) => Predicate.isObject(value) && Object.keys(value).length > 0,
  {
    "lando/authoring-key-presence": true,
    "lando/issue-reason": "build.empty",
    message:
      'Landofile service "build" is empty. Provide Compose image-build keys or Lando build-script keys.',
    toJsonSchema: () => ({ minProperties: 1 }),
  },
);

const ObjectInput = Schema.Struct({
  ...composeFields,
  ...scriptFields,
}).check(
  presence,
  Schema.makeFilter(
    ({ dockerfile, dockerfile_inline }) => dockerfile === undefined || dockerfile_inline === undefined,
    {
      "lando/authoring-key-presence": true,
      "lando/issue-reason": "build.dockerfile-conflict",
      message: 'Landofile service "build" sets both "dockerfile" and "dockerfile_inline". Keep exactly one.',
      toJsonSchema: () => ({ not: { required: ["dockerfile", "dockerfile_inline"] } }),
    },
  ),
);

const knownKeys = indexedPropertyNameCheck(
  new RegExp(`^(?:${Object.keys({ ...composeFields, ...scriptFields }).join("|")})(?![\\s\\S])`, "u"),
  (key) =>
    `Unsupported Compose build key "${key}". Use a listed build key; spell an inline Dockerfile as "dockerfile_inline".`,
  "build.unsupported-key",
);

const BUILD_BLOCK_DESCRIPTION =
  'Build configuration combining optional Lando build-script keys (artifact, prepare, app) with Compose image-build keys (context, dockerfile, dockerfile_inline, args, target). Compose accepts a bare context string and defaults an omitted object context to "." when an image-build key is present. The canonical decoded form keeps dockerfileInline and encodes it back to dockerfile_inline.';

const BuildBlockFrom = Schema.Union([
  Schema.String,
  propertyNameCheckedRecord(ObjectInput, knownKeys),
]).annotate({
  description: BUILD_BLOCK_DESCRIPTION,
});

type BuildBlockShape = typeof BuildBlockCanonical.Type;

type BuildBlockInput = typeof BuildBlockFrom.Type;

const decodeBuildBlock = (input: BuildBlockInput): BuildBlockShape => {
  if (typeof input === "string") return { context: input };
  const scripts = {
    ...(input.artifact === undefined ? {} : { artifact: input.artifact }),
    ...(input.app === undefined ? {} : { app: input.app }),
    ...(input.prepare === undefined ? {} : { prepare: input.prepare }),
  };
  if (!Object.keys(composeFields).some((key) => Object.hasOwn(input, key))) return scripts;

  const args = Array.isArray(input.args)
    ? Object.fromEntries(
        input.args.map((entry) => {
          const separator = entry.indexOf("=");
          return [entry.slice(0, separator), entry.slice(separator + 1)] as const;
        }),
      )
    : input.args;
  return {
    ...scripts,
    context: input.context ?? ".",
    ...(input.dockerfile === undefined ? {} : { dockerfile: input.dockerfile }),
    ...(input.dockerfile_inline === undefined ? {} : { dockerfileInline: input.dockerfile_inline }),
    ...(args === undefined ? {} : { args }),
    ...(input.target === undefined ? {} : { target: input.target }),
  };
};

const encodeBuildBlock = (input: BuildBlockShape): BuildBlockInput => {
  if (input.context === undefined) return input;
  return {
    ...(input.artifact === undefined ? {} : { artifact: input.artifact }),
    ...(input.app === undefined ? {} : { app: input.app }),
    ...(input.prepare === undefined ? {} : { prepare: input.prepare }),
    context: input.context,
    ...(input.dockerfile === undefined ? {} : { dockerfile: input.dockerfile }),
    ...(input.dockerfileInline === undefined ? {} : { dockerfile_inline: input.dockerfileInline }),
    ...(input.args === undefined ? {} : { args: input.args }),
    ...(input.target === undefined ? {} : { target: input.target }),
  };
};

export const BuildBlock = BuildBlockFrom.pipe(
  Schema.decodeTo(
    BuildBlockCanonical,
    SchemaTransformation.transformEffect({
      decode: (input) => Effect.succeed(decodeBuildBlock(input)),
      encode: (input) => Effect.succeed(encodeBuildBlock(input)),
    }),
  ),
).annotate({
  description: BUILD_BLOCK_DESCRIPTION,
});
