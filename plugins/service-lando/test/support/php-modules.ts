import { expect } from "bun:test";
import { runBuiltImage } from "./run-built-image.ts";

/** What `php -m` loads in a built image, by lower-case name. Fails if PHP prints any warning. */
export const loadedPhpModules = async (socketPath: string, image: string): Promise<ReadonlySet<string>> => {
  // Offline, so everything it loads is in the image. LD_BIND_NOW makes an extension that calls a function
  // PHP does not have fail now, not when that code runs. Startup errors go to stderr for the check below.
  const result = await runBuiltImage(
    socketPath,
    image,
    ["php", "-d", "display_errors=stderr", "-d", "display_startup_errors=1", "-m"],
    { offline: true, env: { LD_BIND_NOW: "1" } },
  );
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toMatch(/warning|deprecated/iu);
  return new Set(
    result.stdout
      .split("\n")
      .map((line) =>
        line
          .trim()
          .toLowerCase()
          .replace(/^zend /u, ""),
      )
      .filter((line) => line !== "" && !line.startsWith("[")),
  );
};
