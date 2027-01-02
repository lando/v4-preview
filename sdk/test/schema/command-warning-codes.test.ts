import { expect, test } from "bun:test";
import {
  COMMAND_WARNING_CODES,
  CommandWarningCode,
  type LandoCommandWarning,
  getJsonSchema,
} from "@lando/sdk/schema";
import { Schema } from "effect";

test.each([
  "LANDO_APP_RECORD_NOT_REMOVED",
  "LANDO_CONFIG_CONTROL_CHARACTER",
  "LANDO_CONFIG_UNKNOWN_KEY",
  "LANDO_CONFIG_UPGRADE_STATE_UNAVAILABLE",
  "LANDO_DATABASE_VERSION_UNVERIFIED",
  "LANDO_DATA_VOLUME_NOT_CARRIED",
  "LANDO_DEPENDENCY_STOPPED",
  "LANDO_ENV_FILE_WAITING",
  "LANDO_EVENTS_SKIPPED",
  "LANDO_EVENT_STEP_FAILED",
  "LANDO_FILE_SYNC_COPIES_KEPT",
  "LANDO_GLOBAL_VOLUMES_RETAINED",
  "LANDO_HOST_CHANGE_SKIPPED",
  "LANDO_MACHINE_OWNERSHIP_UNVERIFIED",
  "LANDO_PLUGIN_COMMAND_DESTRUCTIVE_UNDECLARED",
  "LANDO_RESOURCES_SKIPPED",
  "LANDO_ROUTER_HELPER_UNAVAILABLE",
  "LANDO_ROUTER_PORT_OCCUPIED",
  "LANDO_ROUTES_NOT_REPUBLISHED",
  "LANDO_ROUTES_NOT_WITHDRAWN",
  "LANDO_SCRATCH_CLEANUP_FAILED",
  "LANDO_SCRATCH_FORK_LARGE_COPY",
  "LANDO_SCRATCH_MOUNT_DROPPED",
  "LANDO_SCRATCH_RESOURCES_MAY_REMAIN",
  "LANDO_SCRATCH_VOLUME_RETAINED",
  "LANDO_SECRET_FILE_STALE",
  "LANDO_SERVICE_OOM_KILLED",
  "LANDO_SHUTDOWN_STATE_UNKNOWN",
  "LANDO_SSH_AGENT_UNAVAILABLE",
  "LANDO_TRUST_INCOMPLETE",
  "LANDO_URL_UNREACHABLE",
  "LANDO_VOLUME_REPLACED_BY_APP_MOUNT",
  "LANDO_WORKER_NOT_STOPPED",
])("the public warning code schema accepts %s", (code) => {
  expect(Schema.is(CommandWarningCode)(code)).toBe(true);
});

test("the warning code schema describes every catalog entry", () => {
  const alternatives = getJsonSchema("CommandWarningCode").anyOf;
  const entries = Object.entries(COMMAND_WARNING_CODES);
  expect(alternatives).toHaveLength(entries.length);
  expect(alternatives).toEqual(
    expect.arrayContaining(
      entries.map(([code, { summary }]) => expect.objectContaining({ enum: [code], description: summary })),
    ),
  );
});

test("registered warning codes use Lando's prefix and document their condition, remedy, owner and context", () => {
  for (const [code, { summary, remediation, owner, context }] of Object.entries(COMMAND_WARNING_CODES)) {
    expect(code).toStartWith("LANDO_");
    for (const text of [summary, remediation, owner, ...Object.keys(context), ...Object.values(context)]) {
      expect(text.trim(), code).not.toBe("");
    }
  }
});

// Compile-time contract: these are producer literals, not third-party wire inputs.
[
  // @ts-expect-error Lando publishers cannot invent codes.
  { code: "LANDO_TYPO", message: "notice" },
  // @ts-expect-error Only declared context keys are allowed.
  { code: "LANDO_SERVICE_NOT_RESUMED", message: "notice", context: { service: "db", typo: "db" } },
  // @ts-expect-error Only uncoded external events receive the fallback code.
  { code: "LANDO_MESSAGE_WARN", message: "notice" },
  // @ts-expect-error This warning uses message identity and has no context.
  { code: "LANDO_CONFIG_PREEXISTING_ISSUES", message: "notice", context: {} },
  // @ts-expect-error Without the service two independent failures could collapse into one.
  { code: "LANDO_SERVICE_NOT_RESUMED", message: "notice", context: {} },
  // @ts-expect-error Only the result boundary reports omissions.
  { code: "LANDO_WARNINGS_OMITTED", message: "notice" },
  // @ts-expect-error Only the event-output boundary reports dropped frames.
  { code: "LANDO_EVENT_FRAMES_DROPPED", message: "notice" },
  // @ts-expect-error Equal keys in separate config files must not collide.
  { code: "LANDO_CONFIG_UNKNOWN_KEY", message: "notice", context: { path: "routerr" } },
  // @ts-expect-error A file-backed finding has a key as well as a filename.
  { code: "LANDO_CONFIG_CONTROL_CHARACTER", message: "notice", context: { file: "config.yml" } },
  {
    code: "LANDO_EVENT_STEP_FAILED",
    message: "notice",
    // @ts-expect-error Host and project steps have independent index spaces.
    context: { app: "a", event: "post-stop", error: "LandofileEventStepFailedError", index: "0" },
  },
  // @ts-expect-error Two mounts on the same service can use the same store.
  { code: "LANDO_DATA_VOLUME_NOT_CARRIED", message: "notice", context: { service: "db", store: "data" } },
  // @ts-expect-error Even a single-app shutdown must identify the provider.
  {
    code: "LANDO_SERVICE_OOM_KILLED",
    message: "notice",
    context: { app: "a", service: "db", containerId: "old" },
  },
  // @ts-expect-error Neither a specific resource nor the affected orphan group is identified.
  { code: "LANDO_RESOURCES_SKIPPED", message: "notice", context: { app: "a", provider: "lando" } },
  // @ts-expect-error Ports alone do not identify why helper activation failed.
  {
    code: "LANDO_ROUTER_HELPER_UNAVAILABLE",
    message: "notice",
    context: { httpPort: "8080", httpsPort: "8443" },
  },
] satisfies readonly LandoCommandWarning[];

test("an unreachable-URL warning requires the URL even when it supplies a cause", () => {
  type WithoutUrl = { code: "LANDO_URL_UNREACHABLE"; message: string; context: { cause: "dns" } };
  const acceptsMissingUrl: WithoutUrl extends LandoCommandWarning ? true : false = false;
  expect(acceptsMissingUrl).toBe(false);
});

test("an unreachable-URL cause is the scan failure set, not arbitrary text", () => {
  type UnknownCause = {
    code: "LANDO_URL_UNREACHABLE";
    message: string;
    context: { url: string; cause: "other" };
  };
  const acceptsUnknownCause: UnknownCause extends LandoCommandWarning ? true : false = false;
  expect(acceptsUnknownCause).toBe(false);
});
