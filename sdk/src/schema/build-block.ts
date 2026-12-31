import { Effect, Predicate, Schema, SchemaTransformation } from "effect";
import { ArtifactBuildScript, BuildScript } from "./artifacts.ts";
import { assignmentMapNameChecks } from "./assignment-map-names.ts";
import { BuildSecretEntry, secretGrantInput } from "./compose-grants.ts";
import { executionSiteKey } from "./execution-site.ts";
import { assignmentMerge } from "./layer-merge.ts";
import { indexedPropertyNameCheck, propertyNameCheckedRecord } from "./property-name-check.ts";

const anti = Schema.optionalKey(Schema.Never);

const secretsField = Schema.optionalKey(
  secretGrantInput(
    BuildSecretEntry,
    "Secrets the image build can read, as secret store references such as ${secret:NAME}, names of top-level secrets, or long entries. A Dockerfile reads one with RUN --mount=type=secret,id=<name>, and a build.artifact step reads it from /run/secrets/<name>. The value stays out of the image and its history. Changing where a secret comes from rebuilds the image; changing only its value does not.",
  ),
);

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
  secrets: Schema.toType(secretsField),
  context: anti,
  dockerfile: anti,
  dockerfileInline: anti,
  args: anti,
  target: anti,
});

const BuildArgumentMap = propertyNameCheckedRecord(
  Schema.Record(Schema.String, Schema.String),
  ...assignmentMapNameChecks("args"),
);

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
  args: Schema.optionalKey(BuildArgumentMap.annotateKey(assignmentMerge("args"))).annotate({
    description:
      "Build-time ARG values as a map of names to strings. Names must be nonempty and cannot contain = or be __proto__.",
  }),
  target: Schema.optionalKey(Schema.String).annotate({
    description: "Target stage name for a multi-stage Dockerfile build.",
  }),
  artifact: LandoBuildBlock.fields.artifact,
  app: LandoBuildBlock.fields.app,
  prepare: LandoBuildBlock.fields.prepare,
  secrets: LandoBuildBlock.fields.secrets,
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
        BuildArgumentMap,
        Schema.Array(
          Schema.String.check(
            Schema.isPattern(/^(?!__proto__=)[^=]+=/u, {
              message: 'Use "KEY=value" with a nonempty, nonreserved build argument name.',
            }),
          ),
        ),
      ]).annotateKey(assignmentMerge("args")),
    ),
    "build-arg",
  ).annotate({
    description:
      'Build-time ARG values as a name-to-string map or a list of "KEY=value" entries. Names must be nonempty and cannot contain = or be __proto__.',
  }),
  target: Schema.optionalKey(Schema.String).annotate({
    description: "Target stage name for a multi-stage Dockerfile build.",
  }),
} as const;

/** Keys shared by Dockerfile builds and Lando build scripts; they select neither on their own. */
const sharedFields = { secrets: secretsField } as const;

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
  ...sharedFields,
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
  new RegExp(
    `^(?:${Object.keys({ ...composeFields, ...scriptFields, ...sharedFields }).join("|")})(?![\\s\\S])`,
    "u",
  ),
  (key) =>
    `Unsupported Compose build key "${key}". Use a listed build key; spell an inline Dockerfile as "dockerfile_inline".`,
  "build.unsupported-key",
);

const BUILD_BLOCK_DESCRIPTION =
  'Build configuration combining optional Lando build-script keys (artifact, prepare, app) with Compose image-build keys (context, dockerfile, dockerfile_inline, args, target) and secrets for either. Compose accepts a bare context string and defaults an omitted object context to "." when an image-build key is present. The canonical decoded form keeps dockerfileInline and encodes it back to dockerfile_inline.';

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
    ...(input.secrets === undefined ? {} : { secrets: input.secrets }),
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
    ...(input.secrets === undefined ? {} : { secrets: input.secrets }),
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
