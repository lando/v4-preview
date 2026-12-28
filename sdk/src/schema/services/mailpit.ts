import { Schema } from "effect";

import { catalogServiceConfig, catalogServiceType } from "./_catalog.ts";

// ============================================================================
// Mailpit catalog service authoring contract
// ============================================================================

export const MailpitServiceConfig = catalogServiceConfig({
  keys: [
    "image",
    "mailFrom",
    "port",
    "user",
    "environment",
    "routes",
    "ports",
    "command",
    "entrypoint",
    "working_dir",
    "appMount",
    "mounts",
    "storage",
    "endpoints",
    "healthcheck",
    "depends_on",
    "labels",
    "env_file",
    "networks",
    "tls",
    "outboundProxy",
    "providers",
  ],
  type: catalogServiceType(Schema.Literal("mailpit"), "Mailpit catalog service type."),
  identifier: "MailpitServiceConfig",
  title: "Mailpit Service Config",
  description: "Landofile configuration accepted by the Mailpit catalog service.",
});
export type MailpitServiceConfig = typeof MailpitServiceConfig.Type;
