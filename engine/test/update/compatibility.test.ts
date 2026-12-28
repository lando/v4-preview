import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { mutateInstalledPluginRegistry, recordInstalledPlugin } from "../../src/plugins/installed-registry";
import { checkCoreReplacement } from "../../src/update/compatibility";
import { fixture } from "../install/fixtures/replacement";

test("reports all plugin blockers together with the command that removes each one", async () => {
  await using f = await fixture();
  const { pluginsRoot } = f.location;
  for (const plugin of [
    { name: "installed-fixture", range: "^4.0.0", source: "installed" },
    { name: "linked-fixture", range: "<5.0.0", source: "linked" },
    { name: "broken-fixture", range: undefined, source: "installed" },
    { name: "compatible-fixture", range: "^5.0.0", source: "installed" },
  ] as const) {
    const { name, range, source } = plugin;
    const path = join(pluginsRoot, name);
    await mkdir(path, { recursive: true });
    await writeFile(
      join(path, "package.json"),
      range === undefined
        ? "{"
        : JSON.stringify({ name, version: "1.0.0", api: 4, requires: { "@lando/core": range } }),
    );
    const entry = { name, path, version: "1.0.0" };
    if (source === "linked") {
      await Effect.runPromise(
        mutateInstalledPluginRegistry(
          { pluginsRoot, mutation: { operation: "link", entry: { ...entry, linkedPath: path } } },
          (commit) => Effect.promise(commit),
        ),
      );
    } else {
      await recordInstalledPlugin(pluginsRoot, entry);
    }
  }

  const result = await Effect.runPromise(
    Effect.result(checkCoreReplacement({ pluginsRoot, targetCoreVersion: "5.0.0" })),
  );
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    const { message, remediation } = result.failure;
    expect(message).toContain("5.0.0");
    expect(message.split("\n").find((line) => line.includes("installed-fixture"))).toContain("^4.0.0");
    expect(message.split("\n").find((line) => line.includes("linked-fixture"))).toContain("<5.0.0");
    expect(message).toContain(join(pluginsRoot, "broken-fixture", "package.json"));
    expect(message).not.toContain("compatible-fixture");
    expect(remediation).toContain("lando plugin:remove installed-fixture");
    expect(remediation).toContain("lando meta:plugin:unlink linked-fixture");
    expect(remediation).toContain("lando plugin:remove broken-fixture");
  }
});
