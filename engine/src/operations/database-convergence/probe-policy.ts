import type { DatabaseConnection } from "@lando/sdk/schema";
import { Duration } from "effect";

export const credentialProbePolicy = (family: DatabaseConnection["family"]) => ({
  maxAttempts: family === "postgres" ? 15 : 60,
  delay: Duration.millis(250),
  timeout: Duration.seconds(family === "postgres" ? 8 : 24),
});
