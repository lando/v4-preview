import type { ToolingTaskShape } from "@lando/sdk/schema";

export const phpComposerTooling = (service: string) => ({
  composer: {
    cmd: ["composer"],
    description: `Run Composer inside the ${service} service.`,
    wrapper: true,
    // Installing dependencies must work before the service's own command can.
    whenStopped: "park",
  } satisfies ToolingTaskShape,
});
