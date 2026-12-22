import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLandofileLayers } from "@lando/landofile/service";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { Effect } from "effect";
import { appRemoteAdd, appRemoteRemove } from "../../src/operations/remote.ts";

test("remote mutations preserve conditional overlays and refuse a variant-only remote", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lando-remote-variants-"));
  const file = join(cwd, ".lando.yml");
  try {
    await Bun.write(
      file,
      `name: demo
x-data:
  stale: true
variants:
  - when: "{{ true }}"
    config:
      x-data: !override
        selected: true
      remotes:
        staging:
          source: test
`,
    );
    const config = { source: "test" };
    await Effect.runPromise(appRemoteAdd({ cwd, name: "other", config }));
    expect((await Effect.runPromise(loadLandofileLayers(cwd, file))).document.remotes).toMatchObject({
      staging: config,
      other: config,
    });
    await Effect.runPromise(appRemoteRemove({ cwd, name: "other" }));
    const saved = await Bun.file(file).text();
    const loaded = await Effect.runPromise(loadLandofileLayers(cwd, file));
    expect(loaded.document["x-data"]).toEqual({ selected: true });
    expect(loaded.document.remotes).toEqual({ staging: config });
    for (const operation of [
      appRemoteAdd({ cwd, name: "staging", config }),
      appRemoteRemove({ cwd, name: "staging" }),
    ]) {
      await expect(Effect.runPromise(operation)).rejects.toMatchObject({
        remediation: expect.stringContaining("variants[0].config.remotes.staging"),
      });
      expect(await Bun.file(file).text()).toBe(saved);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("remote results mask registered values under non-secret config keys", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-remote-redaction-"));
  const secret = "remote-registered-canary";
  try {
    await Bun.write(join(root, ".lando.yml"), "name: redaction\nruntime: 4\nservices: {}\n");
    const redaction = makeRedactionService();
    await Effect.runPromise(redaction.registerValues([secret]));
    // When
    const result = await Effect.runPromise(
      appRemoteAdd({ cwd: root, name: "dev", config: { source: "test", endpoint: secret } }).pipe(
        Effect.provideService(RedactionService, redaction),
      ),
    );
    // Then
    expect(result.config.endpoint).toBe("[redacted]");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
