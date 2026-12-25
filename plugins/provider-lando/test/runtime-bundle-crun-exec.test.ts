import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { crunExecAdvisory } from "@lando/container-runtime/podman/crun-exec-oom-score-adj";

describe("managed Linux runtime bundle", () => {
  test("pairs its crun with a Podman that can exec rootless", async () => {
    const sources = (await Bun.file(join(import.meta.dir, "..", "runtime-bundle-sources.json")).json()) as {
      readonly bundles: Readonly<
        Record<
          string,
          { readonly components: ReadonlyArray<{ readonly name: string; readonly version: string }> }
        >
      >;
    };

    for (const host of ["linux-x64", "linux-arm64"]) {
      const components = sources.bundles[host]?.components ?? [];
      const version = (name: string) => components.find((component) => component.name === name)?.version;
      const podman = version("podman");
      const crun = version("crun");
      expect({ host, podman, crun }).toEqual({ host, podman: expect.any(String), crun: expect.any(String) });
      // The managed service runs rootless, under the user's oom_score_adj floor.
      const info = {
        version: { Version: podman },
        host: { security: { rootless: true }, ociRuntime: { name: "crun", version: `crun version ${crun}` } },
      };
      expect(crunExecAdvisory(info)).toBeUndefined();
    }
  });
});
