import { Result, Schema } from "effect";
import * as AST from "effect/SchemaAST";
import { DeprecationUsedEvent, LandoEvent } from "../events/index.ts";
import {
  ExecutionArtifactRef,
  ExecutionObservation,
  ExecutionOperationMetadata,
  ExecutionPolicy,
  ExecutionProcessRequest,
  ExecutionProcessResult,
  ExecutionSessionOptions,
} from "../execution/contracts.ts";
import { PreviewAppResult, PreviewedSecret } from "./app-change-preview.ts";
import {
  AppCheckpointInfo,
  AppCheckpointListResult,
  AppCheckpointRemovalResult,
  AppCheckpointRestoreResult,
} from "./app-checkpoints.ts";
import { DestroyPreview } from "./app-destroy-preview.ts";
import { AppPlan } from "./app-plan.ts";
import {
  CheckAppResult,
  DestroyAppResult,
  ExecAppResult,
  InfoAppResult,
  LandofileEventsOutcome,
  RebuildAppResult,
  RestartAppResult,
  StartAppResult,
  StopAppResult,
  StorageListResult,
  StoragePruneResult,
  StorageResetAppResult,
  StorageResetResult,
  ToolingResult,
} from "./app-results.ts";
import {
  AppWorktreeDestroyResult,
  AppWorktreeInfo,
  AppWorktreeListResult,
  CreateWorktreeOptions,
  DestroyWorktreeOptions,
} from "./app-worktrees.ts";
import { CommandWarningCode } from "./command-warning-codes.ts";
import { GlobalConfig, TelemetryConfig } from "./config.ts";
import { ConfigLintResult } from "./config-lint.ts";
import { ConfigUpgrade, ConfigUpgradeCommandResult } from "./config-upgrade.ts";
import { CreateResult } from "./create-result.ts";
import { DataRootResource, DataRootResourceRemoval } from "./data-root-resource.ts";
import { DeprecationNotice, DeprecationNoticeJsonShape, getSchemaDeprecation } from "./deprecation.ts";
import { ServiceDotenvConfig } from "./dotenv.ts";
import { getJsonSchemaWithDeprecations } from "./json-schema-deprecations.ts";
import { getAuthoringInputJsonSchema, projectAuthoringVariant } from "./json-schema-editor.ts";
import {
  repairLandofileExtensions,
  repairTemplateLiteralExtensionRecords,
} from "./json-schema-extensions.ts";
import { publishedFieldMetadata, renderSchemaReferenceMarkdown } from "./json-schema-reference.ts";
import {
  AppMountInput,
  IncludeEntry,
  LandofileShape,
  MountInput,
  RouteObjectInput,
  ServiceConfig,
  ServiceConfigInput,
  StorageInput,
  ToolingArgShape,
  ToolingFlagShape,
  ToolingTaskShape,
} from "./landofile.ts";
import {
  LandofileAuthoringFragment,
  LandofileAuthoringFragmentWire,
  LandofileAuthoringShape,
  LandofileAuthoringShapeWire,
} from "./landofile-authoring.ts";
import { CommandResultEnvelope, StreamFrame } from "./machine-output.ts";
import { CheckResult } from "./networking.ts";
import { PluginManifest } from "./plugin.ts";
import { RecipeManifest } from "./recipe.ts";
import { RecipeSource } from "./recipe-source.ts";
import {
  ReclaimableStorageInventory,
  ReclaimableStorageItem,
  ReclaimableStorageItemOutcome,
  ReclaimableStorageRemoval,
} from "./reclaimable-storage.ts";
import {
  AppRemoteEntry,
  AppRemoteMutationResult,
  RemoteEnvironment,
  RemoteTestResult,
  SyncResult,
} from "./remote-sync.ts";
import { ScheduleJob } from "./schedule.ts";
import { ServiceInfo, StartedService } from "./service-info.ts";
import {
  AdminerServiceConfig,
  DesktopServiceConfig,
  DotnetServiceConfig,
  LocalStackServiceConfig,
  MailhogServiceConfig,
  MailpitServiceConfig,
  MinIOServiceConfig,
  MssqlServiceConfig,
  MysqlServiceConfig,
  PhpMyAdminServiceConfig,
  PhpServiceConfig,
  RabbitMQServiceConfig,
  TomcatServiceConfig,
  VarnishServiceConfig,
  XhguiServiceConfig,
} from "./services/index.ts";
import { StorageResetApproval, StorageResetRequest, StorageResetScope } from "./storage-reset.ts";
import { TemplateSource } from "./template-source.ts";
import { ShareStopAppResult, TunnelSession } from "./tunnel.ts";
import {
  WorkspaceAction,
  WorkspaceClaim,
  WorkspaceExport,
  WorkspaceFetch,
  WorkspaceHeadroom,
  WorkspaceInfo,
  WorkspacePlacement,
  WorkspaceReceipt,
  WorkspaceRemoveResult,
  WorkspaceStatus,
} from "./workspace.ts";

export {
  assertJsonSchemaDeprecationsValid,
  getJsonSchemaWithDeprecations,
  schemaDeprecationsFromJsonSchema,
} from "./json-schema-deprecations.ts";
export { renderSchemaReferenceMarkdown } from "./json-schema-reference.ts";

type JsonObject = Record<string, unknown>;

export type PublicSchema = Schema.Top;

export type PublicSchemaMetadata = {
  readonly id: JsonSchemaName;
  readonly title: string;
  readonly description: string;
  readonly packageExport: `@lando/sdk/schema#${JsonSchemaName}`;
  readonly jsonSchemaPath: `dist/schemas/${string}.json`;
  readonly docsPath: `docs/reference/schemas/${string}.mdx`;
  readonly deprecated: boolean;
};

export type PublicSchemaReferencePage = {
  readonly id: JsonSchemaName;
  readonly docsPath: PublicSchemaMetadata["docsPath"];
  readonly content: string;
};

const schemaRegistry = <const Name extends string>(
  schemas: Readonly<Record<Name, PublicSchema>>,
): Readonly<Record<Name, PublicSchema>> => schemas;

const catalogServiceSchemaRegistry = schemaRegistry({
  AdminerServiceConfig,
  DesktopServiceConfig,
  DotnetServiceConfig,
  LocalStackServiceConfig,
  MailhogServiceConfig,
  MailpitServiceConfig,
  MinIOServiceConfig,
  MssqlServiceConfig,
  MysqlServiceConfig,
  PhpMyAdminServiceConfig,
  PhpServiceConfig,
  RabbitMQServiceConfig,
  TomcatServiceConfig,
  VarnishServiceConfig,
  XhguiServiceConfig,
});

const rawPublicSchemaRegistry = schemaRegistry({
  // Authoring & configuration contracts
  LandofileShape,
  LandofileAuthoringShape,
  LandofileAuthoringFragment,
  LandofileAuthoringShapeWire,
  LandofileAuthoringFragmentWire,
  GlobalConfig,
  ServiceConfig,
  ServiceConfigInput,
  IncludeEntry,
  // Documented Landofile & tooling sub-contracts
  AppMountInput,
  MountInput,
  StorageInput,
  ServiceDotenvConfig,
  ScheduleJob,
  RouteObjectInput,
  ToolingTaskShape,
  ToolingFlagShape,
  ToolingArgShape,
  TelemetryConfig,
  LandofileEventsOutcome,
  DeprecationNotice,
  // External wire, CLI, MCP, plugin & recipe contracts
  AppPlan,
  AppCheckpointInfo,
  AppCheckpointListResult,
  AppCheckpointRemovalResult,
  AppCheckpointRestoreResult,
  AppWorktreeInfo,
  AppWorktreeListResult,
  AppWorktreeDestroyResult,
  CreateWorktreeOptions,
  DestroyWorktreeOptions,
  CommandResultEnvelope,
  CommandWarningCode,
  StreamFrame,
  LandoEvent,
  ExecutionArtifactRef,
  ExecutionObservation,
  ExecutionOperationMetadata,
  ExecutionPolicy,
  ExecutionProcessRequest,
  ExecutionProcessResult,
  ExecutionSessionOptions,
  DeprecationUsedEvent,
  PluginManifest,
  RecipeManifest,
  RecipeSource,
  TemplateSource,
  CreateResult,
  ServiceInfo,
  StartedService,
  CheckResult,
  DataRootResource,
  DataRootResourceRemoval,
  ReclaimableStorageItem,
  ReclaimableStorageItemOutcome,
  ReclaimableStorageInventory,
  ReclaimableStorageRemoval,
  StartAppResult,
  StopAppResult,
  RestartAppResult,
  RebuildAppResult,
  DestroyAppResult,
  DestroyPreview,
  StorageListResult,
  StoragePruneResult,
  StorageResetScope,
  StorageResetApproval,
  StorageResetRequest,
  StorageResetResult,
  StorageResetAppResult,
  InfoAppResult,
  CheckAppResult,
  PreviewAppResult,
  PreviewedSecret,
  ExecAppResult,
  ToolingResult,
  TunnelSession,
  ShareStopAppResult,
  SyncResult,
  AppRemoteEntry,
  AppRemoteMutationResult,
  RemoteTestResult,
  RemoteEnvironment,
  ConfigLintResult,
  ConfigUpgrade,
  ConfigUpgradeCommandResult,
  WorkspaceAction,
  WorkspaceClaim,
  WorkspaceExport,
  WorkspaceFetch,
  WorkspaceHeadroom,
  WorkspaceInfo,
  WorkspacePlacement,
  WorkspaceReceipt,
  WorkspaceRemoveResult,
  WorkspaceStatus,
});

const titleFromSchemaName = (schemaName: string): string =>
  schemaName.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");

const BUILT_IN_DESCRIPTIONS = new Set([
  "a string",
  "a number",
  "a boolean",
  "a bigint",
  "a symbol",
  "an object in the TypeScript meaning, i.e. the `object` type",
]);

const BUILT_IN_SCHEMA_TITLES = new Set(["string", "number", "boolean", "bigint", "symbol", "object"]);

const schemaDescription = (schemaName: string, ast: AST.AST): string => {
  const own = AST.resolveDescription(ast);
  return own !== undefined && !BUILT_IN_DESCRIPTIONS.has(own)
    ? own
    : `Public Lando schema contract for ${titleFromSchemaName(schemaName)}.`;
};

const annotatePublicEntry = <S extends PublicSchema>(schemaName: string, schema: S): S =>
  schema.annotate({
    identifier: AST.resolveIdentifier(schema.ast) ?? schemaName,
    title: AST.resolveTitle(schema.ast) ?? titleFromSchemaName(schemaName),
    description: schemaDescription(schemaName, schema.ast),
  }) as S;

const annotateRegistry = <const T extends Readonly<Record<string, PublicSchema>>>(
  registry: T,
): { readonly [K in keyof T]: T[K] } =>
  Object.fromEntries(
    Object.entries(registry).map(([name, schema]) => [name, annotatePublicEntry(name, schema)]),
  ) as { readonly [K in keyof T]: T[K] };

export const publicSchemaRegistry = {
  ...annotateRegistry(rawPublicSchemaRegistry),
  ...annotateRegistry(catalogServiceSchemaRegistry),
};

export type JsonSchemaName = keyof typeof publicSchemaRegistry;
export const JSON_SCHEMA_NAMES = Object.keys(publicSchemaRegistry) as ReadonlyArray<JsonSchemaName>;

export const schemaArtifactFilename = (schemaName: JsonSchemaName): `${string}.json` =>
  `${schemaName
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .toLowerCase()}.json`;

const schemaMetadata = (schemaName: JsonSchemaName): PublicSchemaMetadata => {
  const schema = publicSchemaRegistry[schemaName];
  const artifactFilename = schemaArtifactFilename(schemaName);
  const docsBasename = artifactFilename.replace(/\.json$/, "");
  const titleAnnotation = AST.resolveTitle(schema.ast);
  return {
    id: schemaName,
    title:
      titleAnnotation !== undefined && !BUILT_IN_SCHEMA_TITLES.has(titleAnnotation)
        ? titleAnnotation
        : titleFromSchemaName(schemaName),
    description: schemaDescription(schemaName, schema.ast),
    packageExport: `@lando/sdk/schema#${schemaName}`,
    jsonSchemaPath: `dist/schemas/${artifactFilename}`,
    docsPath: `docs/reference/schemas/${docsBasename}.mdx`,
    deprecated: getSchemaDeprecation(schema.ast) !== undefined,
  };
};

export const publicSchemaMetadataIndex = JSON_SCHEMA_NAMES.map(schemaMetadata);

export type PublicSchemaAnnotationIssue = {
  readonly schema: JsonSchemaName | string;
  readonly path: string;
  readonly message: string;
};

export type PublicSchemaAnnotationExemptions = {
  readonly topLevel?: ReadonlySet<string>;
  readonly fields?: ReadonlySet<string>;
};

const hasOwnUsefulDescription = (annotations: Schema.Annotations.Annotations | undefined): boolean => {
  const value = annotations?.description ?? annotations?.expected;
  return typeof value === "string" && value.trim().length > 0 && !BUILT_IN_DESCRIPTIONS.has(value);
};

const hasOptionalMemberUsefulDescription = (type: AST.AST): boolean => {
  if (!AST.isUnion(type)) return false;
  const declared = type.types.filter((member) => !AST.isUndefined(member));
  return declared.length === 1 && hasOwnUsefulDescription((declared[0] as AST.AST).annotations);
};

const hasSchemaStringAnnotation = (ast: AST.AST, key: string): boolean => {
  const annotation = AST.resolveAt<unknown>(key)(ast);
  return typeof annotation === "string" && annotation.trim().length > 0;
};

const hasSchemaUsefulDescription = (ast: AST.AST): boolean => {
  const annotation = AST.resolveDescription(ast);
  if (annotation === undefined || annotation.trim().length === 0) return false;
  if (!BUILT_IN_DESCRIPTIONS.has(annotation)) return true;
  return AST.resolveIdentifier(ast) !== undefined && ast._tag !== "Objects";
};

const fieldName = (name: PropertyKey): string => (typeof name === "symbol" ? name.toString() : String(name));

const isSelfExplanatoryPublicField = (name: string): boolean => name === "_tag" || name.startsWith("x-");

const hasUsefulFieldDescription = (property: AST.PropertySignature): boolean =>
  hasOwnUsefulDescription(property.type.context?.annotations) ||
  hasOwnUsefulDescription(property.type.annotations) ||
  hasOwnUsefulDescription(AST.resolve(property.type)) ||
  hasOptionalMemberUsefulDescription(property.type);

const inheritsLandofileFieldDescription = (schemaName: string, name: PropertyKey): boolean => {
  if (!/^LandofileAuthoring(?:Shape|Fragment)(?:Wire)?$/.test(schemaName)) return false;
  const property = propertySignatures(LandofileShape.ast).find((entry) => entry.name === name);
  return property !== undefined && hasUsefulFieldDescription(property);
};

const propertySignatures = (ast: AST.AST): ReadonlyArray<AST.PropertySignature> => {
  if (AST.isObjects(ast)) return ast.propertySignatures;
  if (ast.encoding !== undefined) return propertySignatures(AST.toEncoded(ast));
  if (AST.isSuspend(ast)) return propertySignatures(ast.thunk());
  if (AST.isUnion(ast)) {
    const [first, ...rest] = ast.types.map(propertySignatures);
    return (
      first?.filter((property) =>
        rest.every((members) => members.some((member) => member.name === property.name)),
      ) ?? []
    );
  }
  return [];
};

const schemaFromAst = (ast: AST.AST): Schema.Codec<unknown> => Schema.make<Schema.Codec<unknown>>(ast);

const validateExamples = (
  schemaName: JsonSchemaName | string,
  path: string,
  schema: Schema.Top,
): ReadonlyArray<PublicSchemaAnnotationIssue> => {
  const examples = AST.resolveAt<ReadonlyArray<unknown>>("examples")(schema.ast);
  if (examples === undefined) return [];
  return examples.flatMap((example, index): ReadonlyArray<PublicSchemaAnnotationIssue> => {
    const decoded = Schema.decodeUnknownResult(schemaFromAst(schema.ast))(example);
    if (Result.isSuccess(decoded)) return [];
    return [
      {
        schema: schemaName,
        path: `${path}.examples[${index}]`,
        message: "Example does not decode successfully.",
      },
    ];
  });
};

export const validatePublicSchemaAnnotations = (
  registry: Record<string, PublicSchema> = publicSchemaRegistry,
  exemptions: PublicSchemaAnnotationExemptions = {},
  artifacts?: ReadonlyMap<string, unknown>,
): ReadonlyArray<PublicSchemaAnnotationIssue> => {
  const issues: PublicSchemaAnnotationIssue[] = [];
  for (const [schemaName, schema] of Object.entries(registry)) {
    const isTopLevelExempt = exemptions.topLevel?.has(schemaName) ?? false;
    if (!isTopLevelExempt && !hasSchemaStringAnnotation(schema.ast, "identifier")) {
      issues.push({
        schema: schemaName,
        path: schemaName,
        message: "Missing required identifier annotation.",
      });
    }
    if (!isTopLevelExempt && !hasSchemaStringAnnotation(schema.ast, "title")) {
      issues.push({ schema: schemaName, path: schemaName, message: "Missing required title annotation." });
    }
    if (!isTopLevelExempt && !hasSchemaUsefulDescription(schema.ast)) {
      issues.push({
        schema: schemaName,
        path: schemaName,
        message: "Missing required description annotation.",
      });
    }

    issues.push(...validateExamples(schemaName, schemaName, schema));

    const encodedFields = propertySignatures(AST.toEncoded(schema.ast));
    for (const property of propertySignatures(schema.ast)) {
      const name = fieldName(property.name);
      const fieldPath = `${schemaName}.${name}`;
      issues.push(...validateExamples(schemaName, fieldPath, schemaFromAst(property.type)));
      const encodedField = encodedFields.find(({ name: key }) => key === property.name);
      const encoded = encodedField?.type;
      const declaredDefault = encoded?.context?.annotations?.default;
      if (
        declaredDefault !== undefined &&
        (encoded?.context?.annotations?.description !== undefined || hasUsefulFieldDescription(property))
      ) {
        const published = publishedFieldMetadata(schema, name, artifacts?.get(schemaName));
        if (
          published.description === undefined ||
          published.defaults.length === 0 ||
          !published.defaults.every((value) => JSON.stringify(value) === JSON.stringify(declaredDefault))
        ) {
          issues.push({
            schema: schemaName,
            path: fieldPath,
            message: "The published field must retain its declared default and description.",
          });
        }
      }
      if (
        !hasUsefulFieldDescription(property) &&
        !inheritsLandofileFieldDescription(schemaName, property.name) &&
        !(
          AST.isUnion(schema.ast) &&
          schema.ast.types.every((member) => {
            const field = propertySignatures(member).find((entry) => entry.name === property.name);
            return field !== undefined && hasUsefulFieldDescription(field);
          })
        ) &&
        !(exemptions.fields?.has(fieldPath) ?? false) &&
        !isSelfExplanatoryPublicField(name)
      ) {
        issues.push({
          schema: schemaName,
          path: fieldPath,
          message: "Missing field description annotation or self-explanatory field exemption.",
        });
      }
    }
  }
  return issues;
};

export const assertPublicSchemaAnnotations = (
  registry: Record<string, PublicSchema> = publicSchemaRegistry,
  exemptions?: PublicSchemaAnnotationExemptions,
  artifacts?: ReadonlyMap<string, unknown>,
): void => {
  const issues = validatePublicSchemaAnnotations(registry, exemptions, artifacts);
  if (issues.length === 0) return;
  throw new Error(
    `Public schema annotation gate failed:\n${issues.map((issue) => `- ${issue.path}: ${issue.message}`).join("\n")}`,
  );
};

export const renderPublicSchemaReferencePages = (
  artifactFor: (name: JsonSchemaName) => JsonObject = (name) => getJsonSchema(name) as JsonObject,
): ReadonlyArray<PublicSchemaReferencePage> =>
  publicSchemaMetadataIndex.map((metadata) => ({
    id: metadata.id,
    docsPath: metadata.docsPath,
    content: renderSchemaReferenceMarkdown(metadata.id, publicSchemaRegistry[metadata.id], {
      jsonSchema: artifactFor(metadata.id),
      jsonSchemaPath: metadata.jsonSchemaPath,
      title: metadata.title,
      description: metadata.description,
    }),
  }));

const schemaForPublicName = (schemaName: JsonSchemaName) =>
  Object.hasOwn(catalogServiceSchemaRegistry, schemaName)
    ? catalogServiceSchemaRegistry[schemaName as keyof typeof catalogServiceSchemaRegistry]
    : rawPublicSchemaRegistry[schemaName as keyof typeof rawPublicSchemaRegistry];

export const getJsonSchema = (schemaName: JsonSchemaName) => {
  if (schemaName === "LandofileAuthoringShape") return getAuthoringInputJsonSchema("LandofileShape");
  if (schemaName === "GlobalConfig") return getAuthoringInputJsonSchema("GlobalConfig");
  if (schemaName === "DeprecationNotice") return getJsonSchemaWithDeprecations(DeprecationNoticeJsonShape);
  if (schemaName === "LandofileShape") {
    const schema = getJsonSchemaWithDeprecations(LandofileShape);
    repairLandofileExtensions(schema);
    return schema;
  }
  if (schemaName === "ServiceConfig" || schemaName === "ServiceConfigInput") {
    const schema = getJsonSchemaWithDeprecations(rawPublicSchemaRegistry[schemaName]);
    repairTemplateLiteralExtensionRecords(schema);
    return schema;
  }
  if (
    schemaName === "LandofileAuthoringFragment" ||
    schemaName === "LandofileAuthoringShapeWire" ||
    schemaName === "LandofileAuthoringFragmentWire"
  ) {
    return projectAuthoringVariant(schemaName);
  }
  return getJsonSchemaWithDeprecations(schemaForPublicName(schemaName));
};
