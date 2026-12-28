import { withResolvedCwd } from "@lando/engine/landofile/app-resolution";
import type { McpResourceEntry } from "@lando/mcp/service";
import {
  COMMAND_WARNING_CODES,
  CommandWarningCode,
  CommandWarningDescriptor,
  InfoAppResult,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { resolveApp } from "./app/resolve";
import { withUserDataInUse } from "./cli/command-in-use";
import { AppConfigResultSchema, appConfig, appConfigRedactionTokens } from "./cli/commands/app-config";
import { resilientDoctorReport } from "./cli/commands/doctor-bootstrap";
import { DoctorReportSchema } from "./cli/commands/doctor-contract";
import { AppsListResultSchema, listServices } from "./cli/commands/list";

export const resources: ReadonlyArray<McpResourceEntry> = [
  {
    uri: "lando://app/config",
    name: "App configuration",
    description: "Resolved configuration for the current app.",
    resultSchema: AppConfigResultSchema,
    redactionTokens: appConfigRedactionTokens,
    read: withUserDataInUse(
      Effect.gen(function* () {
        const app = yield* resolveApp();
        return yield* withResolvedCwd(app.root, appConfig({ subcommand: "view" }));
      }),
    ),
  },
  {
    uri: "lando://app/info",
    name: "App information",
    description: "Services and endpoints for the current app.",
    resultSchema: InfoAppResult,
    read: withUserDataInUse(
      Effect.gen(function* () {
        const app = yield* resolveApp();
        return yield* app.info({ deep: true });
      }),
    ),
  },
  {
    uri: "lando://apps",
    name: "Apps",
    description: "Known apps and their services.",
    resultSchema: AppsListResultSchema,
    read: withUserDataInUse(listServices()),
  },
  {
    uri: "lando://doctor",
    name: "Doctor",
    description: "Host-safe diagnostics without applying fixes.",
    resultSchema: DoctorReportSchema,
    read: withUserDataInUse(resilientDoctorReport()),
  },
  {
    uri: "lando://warning-codes",
    scope: "session",
    name: "Warning codes",
    description: "When Lando raises each warning, what to do, its context keys, and which package raises it.",
    resultSchema: Schema.Record(CommandWarningCode, CommandWarningDescriptor),
    read: Effect.succeed(COMMAND_WARNING_CODES),
  },
];
