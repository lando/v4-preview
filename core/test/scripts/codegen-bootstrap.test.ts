import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = resolve(import.meta.dirname, "../../..");

describe("codegen clean-checkout bootstrap", () => {
  test("codegen needs no circular bootstrap stub modules and pure command metadata imports directly", async () => {
    const codegenSource = await Bun.file(resolve(repoRoot, "scripts/codegen.ts")).text();
    expect(codegenSource).not.toContain("BOOTSTRAP_MODULES");
    expect(codegenSource).not.toContain("ensureCodegenBootstrapModules");

    const metaUrl = pathToFileURL(resolve(repoRoot, "core/src/cli/built-in-command-meta.ts")).href;
    const meta = (await import(metaUrl)) as {
      readonly BUILT_IN_COMMAND_IDS: ReadonlyArray<string>;
      readonly HOST_PROXY_RUNLANDO_ALLOWLIST: ReadonlyArray<string>;
    };
    expect(meta.BUILT_IN_COMMAND_IDS.length).toBeGreaterThan(0);
    expect(meta.HOST_PROXY_RUNLANDO_ALLOWLIST.length).toBeGreaterThan(0);
  });
});
