import { Schema } from "effect";

import { catalogServiceConfig, catalogServiceType } from "./_catalog.ts";

// ============================================================================
// XHGui catalog service authoring contract
// ============================================================================

export const XhguiServiceConfig = catalogServiceConfig({
  type: catalogServiceType(Schema.Literal("xhgui"), "XHGui catalog service type."),
  identifier: "XhguiServiceConfig",
  title: "XHGui Service Config",
  description: "Landofile configuration accepted by the XHGui catalog service.",
});
export type XhguiServiceConfig = typeof XhguiServiceConfig.Type;
