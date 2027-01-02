import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { phpExtensionsBuildStep } from "../src/services/php-extensions.ts";
import { PHP_IMAP_LIBC_CLIENT_PINS } from "../src/services/php-imap-libc-client.ts";

describe("PHP imap's libc-client files", () => {
  test("key the build only when imap installs them", () => {
    // Given / When
    const keyed = (names: Parameters<typeof phpExtensionsBuildStep>[1]) =>
      phpExtensionsBuildStep("8.3", names)?.buildKeyInputs;
    // Then
    expect(keyed(["imap"])).toMatchObject({ extensions: { imapLibcClient: PHP_IMAP_LIBC_CLIENT_PINS } });
    expect(keyed(["soap"])).not.toHaveProperty("extensions.imapLibcClient");
  });

  describe.skipIf(process.platform === "win32")("installing imap", () => {
    /** Runs the step with the image's tools replaced, and returns the packages apt-get installed. */
    const install = async (architecture: string, tools: Readonly<Record<string, string>>) => {
      const root = await mkdtemp(join(tmpdir(), "lando-php-imap-"));
      try {
        const scripts = {
          dpkg: `echo ${architecture}`,
          "apt-get": 'echo "$*" >> "$TRACE"',
          curl: "exit 0",
          sha256sum: "exit 0",
          "docker-php-source": "exit 0",
          "docker-php-ext-configure": "exit 0",
          "docker-php-ext-install": "exit 0",
          ...tools,
        };
        for (const [name, script] of Object.entries(scripts)) {
          await Bun.write(join(root, name), `#!/bin/sh\n${script}\n`);
          await chmod(join(root, name), 0o700);
        }
        const command = String(phpExtensionsBuildStep("8.3", ["imap"])?.command)
          .replaceAll("/tmp/lando-imap", join(root, "imap"))
          .replaceAll("/var/lib/apt", join(root, "apt"));
        const child = Bun.spawn(["/bin/sh", "-c", command], {
          env: {
            ...process.env,
            PATH: `${root}:${process.env.PATH}`,
            TRACE: join(root, "trace"),
            TMPDIR: root,
          },
          stdout: "ignore",
          stderr: "pipe",
        });
        const [exit, output] = await Promise.all([child.exited, new Response(child.stderr).text()]);
        const calls = (await Bun.file(join(root, "trace")).text()).trimEnd().split("\n");
        return {
          exit,
          output,
          installed: calls
            .filter((call) => call.includes(" install "))
            .flatMap((call) =>
              call.split(" ").filter((word) => word.startsWith("lib") || word.startsWith("/")),
            )
            .map((word) => word.replace(`${root}/`, "")),
        };
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    };

    test.each(["amd64", "arm64"])("takes the pinned %s files and leaves the rest to apt", async (arch) => {
      // Given / When: curl accepts only files for this architecture.
      const { exit, output, installed } = await install(arch, {
        curl: `for url; do :; done; case "$url" in *_${arch}.deb) exit 0 ;; *) exit 22 ;; esac`,
      });
      // Then
      expect(exit, output).toBe(0);
      expect(installed.toSorted()).toEqual([
        "imap/libc-client2007e-dev.deb",
        "imap/libc-client2007e.deb",
        "imap/mlock.deb",
        "libkrb5-dev",
      ]);
    });

    test.each([
      { failure: "a download fails", architecture: "amd64", tools: { curl: "exit 22" } },
      { failure: "a file has the wrong checksum", architecture: "amd64", tools: { sha256sum: "exit 1" } },
      { failure: "no files are pinned for the architecture", architecture: "s390x", tools: {} },
    ])("installs nothing when $failure", async ({ architecture, tools }) => {
      // Given / When
      const { exit, output, installed } = await install(architecture, tools);
      // Then
      expect(exit).not.toBe(0);
      expect(installed).toEqual([]);
      expect(output).toContain("Lando could not install the Debian packages for these PHP extensions: imap.");
    });
  });
});
