import { Schema } from "effect";

import { catalogServiceConfig, catalogServiceType } from "./_catalog.ts";

// ============================================================================
// Desktop catalog service authoring contract
// ============================================================================

export const DesktopServiceConfig = catalogServiceConfig({
  type: catalogServiceType(Schema.Literal("desktop"), "Desktop catalog service type."),
  identifier: "DesktopServiceConfig",
  title: "Desktop Service Config",
  description: "Landofile configuration accepted by the desktop catalog service.",
});
export type DesktopServiceConfig = typeof DesktopServiceConfig.Type;
