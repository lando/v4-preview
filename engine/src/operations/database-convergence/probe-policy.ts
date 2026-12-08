import type { DatabaseConnection } from "@lando/sdk/schema";
import { Duration } from "effect";

/**
 * How long read-only credential checks keep retrying a database that is still starting or
 * recovering. Attempts are at least one delay apart, so the window, not the attempt count, ends
 * the retries.
 */
export const credentialRetryWindow = (family: DatabaseConnection["family"]) => {
  const windowMs = family === "postgres" ? 8_000 : 24_000;
  const delay = Duration.millis(250);
  return { windowMs, delay, maxAttempts: windowMs / Duration.toMillis(delay) + 1 };
};

/** Probe policy for a read-only credential check that may be interrupted when the window closes. */
export const credentialProbePolicy = (family: DatabaseConnection["family"]) => {
  const { windowMs, delay, maxAttempts } = credentialRetryWindow(family);
  return { maxAttempts, delay, timeout: Duration.millis(windowMs) };
};
