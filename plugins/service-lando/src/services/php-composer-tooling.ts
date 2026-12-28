import type { ToolingTaskShape } from "@lando/sdk/schema";
import { PHP_COMPOSER_LAUNCHER } from "./php-composer-cache.ts";

export const phpComposerTooling = (service: string) => ({
  composer: {
    cmd: [PHP_COMPOSER_LAUNCHER],
    description: `Run Composer inside the ${service} service.`,
    wrapper: true,
    // Installing dependencies must work before the service's own command can.
    whenStopped: "park",
  } satisfies ToolingTaskShape,
});
