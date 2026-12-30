import { Schema } from "effect";

import { catalogServiceConfig, catalogServiceType } from "./_catalog.ts";

// ============================================================================
// .NET catalog service authoring contract
// ============================================================================

export const DOTNET_SERVICE_VERSIONS = ["8.0", "9.0", "10.0", "11.0"] as const;

export const DotnetServiceConfig = catalogServiceConfig({
  type: catalogServiceType(
    Schema.Literals(["dotnet", ...DOTNET_SERVICE_VERSIONS.map((version) => `dotnet:${version}` as const)]),
    ".NET catalog service type and supported major-version aliases.",
  ),
  identifier: "DotnetServiceConfig",
  title: "Dotnet Service Config",
  description: "Landofile configuration accepted by the .NET catalog service.",
});
export type DotnetServiceConfig = typeof DotnetServiceConfig.Type;
