import { JSON_SCHEMA_NAMES } from "@lando/sdk/schema";

export const authoredSchemaNames = JSON_SCHEMA_NAMES.filter(
  (name) =>
    /^(LandofileShape|LandofileAuthoring(?:Shape|Fragment)(?:Wire)?|GlobalConfig|PluginManifest|RecipeManifest|IncludeEntry|ToolingIncludeShape)$/.test(
      name,
    ) || /Lock(?:file|File|Entries|Entry)?(?:Schema)?$/.test(name),
);
