import type { RuntimeProviderShape } from "@lando/sdk/services";

import { republishCommandWarnings } from "../services/republish-command-warnings.ts";

/**
 * Reports a provider's advisories to the running command, which keeps one of each. Commands that
 * are about to use the engine call this; inspection commands do not, so the warning stays rare.
 */
export const publishProviderAdvisories = (provider: Pick<RuntimeProviderShape, "advisories">) =>
  republishCommandWarnings(provider.advisories ?? []);
