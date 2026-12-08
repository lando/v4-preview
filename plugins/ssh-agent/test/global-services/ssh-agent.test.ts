import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { ServiceConfig } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

import sshAgentGlobalService, { loadSshAgentServiceConfig } from "../../src/global-service.ts";

let root: string;
let home: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-ssh-agent-"));
  home = join(root, "home");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const decodeConfig = (platform: NodeJS.Platform = "linux"): Promise<ServiceConfig> =>
  Effect.runPromise(loadSshAgentServiceConfig(makeLandoPaths({ platform }), home));

const commandText = (config: ServiceConfig): string =>
  typeof config.command === "string" ? config.command : (config.command?.join("\n") ?? "");

describe("ssh-agent global service ServiceConfig", () => {
  test("default export is an Effect producing a valid ServiceConfig", async () => {
    const config = Schema.decodeUnknownSync(Schema.toType(ServiceConfig))(
      await Effect.runPromise(sshAgentGlobalService),
    );
    expect(config.api).toBe(4);
    // Compose services apply authored mounts; the socket directory must reach the host.
    expect(config.type).toBe("compose");
    expect(config.appMount).toBe(false);
  });

  test("uses Alpine Linux base image", async () => {
    const config = await decodeConfig();
    expect(config.image).toBe("alpine:3.20");
  });

  test("bakes agent tools at build time and starts without package downloads", async () => {
    // Given
    const config = await decodeConfig();
    // When
    const text = commandText(config);
    // Then
    expect(config.build).toEqual({
      artifact: [{ run: "apk add --no-cache openssh-client socat", user: "root" }],
    });
    expect(text).not.toContain("apk");
    // Proves ssh-agent is actually started
    expect(text).toContain("eval $(ssh-agent -s -a /tmp/ssh-agent.sock)");
    // Proves socket permissions are set
    expect(text).toContain(
      "UNIX-LISTEN:/run/lando/ssh-agent/agent.sock,fork,mode=0666 UNIX-CONNECT:/tmp/ssh-agent.sock",
    );
    expect(text).toContain("chmod 755 /run/lando/ssh-agent");
    // Proves host keys are loaded
    expect(text).toContain("ssh-add");
  });

  test("does NOT run as a no-op sleep container", async () => {
    const config = await decodeConfig();
    const text = commandText(config);
    // The old stub just ran "tail -f /dev/null" with no ssh-agent
    // Prove we're not that stub by checking for actual ssh-agent work
    expect(text).toContain("ssh-agent");
    expect(text).toContain(
      "exec socat UNIX-LISTEN:/ssh-auth/ssh-agent.sock,fork,mode=0666 UNIX-CONNECT:/tmp/ssh-agent.sock",
    );
  });

  test("omits the host key bind without creating a missing home", async () => {
    const config = await decodeConfig();
    expect(config.mounts).toEqual([
      {
        type: "bind",
        source: join(makeLandoPaths({ platform: "linux" }).roots.userDataRoot, "ssh"),
        target: "/ssh-auth",
        readOnly: false,
      },
    ]);
    expect(config.volumes).toBeUndefined();
    await expect(stat(home)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.each(["linux", "win32"] as const)(
    "adds a strict read-only bind when keys appear on %s",
    async (platform) => {
      const before = await decodeConfig(platform);
      const source = join(home, ".ssh");
      await mkdir(source, { recursive: true });

      const regenerated = Schema.encodeSync(ServiceConfig)(await decodeConfig(platform));
      const after = Schema.decodeUnknownSync(ServiceConfig)(regenerated);
      expect(after.volumes).toBeUndefined();
      expect(after.mounts).toEqual([
        ...(before.mounts ?? []),
        { type: "bind", source: "~/.ssh", target: "/root/.ssh", readOnly: true, createHostPath: false },
      ]);
    },
  );

  test("sets SSH_AUTH_SOCK environment variable to the agent socket", async () => {
    const config = await decodeConfig();
    expect(config.environment).toEqual({
      SSH_AUTH_SOCK: "/run/lando/ssh-agent/agent.sock",
    });
  });

  test("declares the runtime socket volume as global app storage", async () => {
    const config = await decodeConfig();
    expect(config.storage).toEqual(["/run/lando/ssh-agent"]);
  });

  test("creates the socket in /ssh-auth directory (bind-mounted from host)", async () => {
    const config = await decodeConfig();
    const text = commandText(config);
    expect(text).toContain("mkdir -p /ssh-auth");
    expect(text).toContain("/ssh-auth/ssh-agent.sock");
  });

  test("loads host keys with ssh-add and handles passphrase-protected keys gracefully", async () => {
    const config = await decodeConfig();
    const text = commandText(config);
    // ssh-add without args loads standard keys (id_rsa, id_dsa, id_ecdsa, id_ed25519)
    expect(text).toContain("ssh-add");
    // Passphrase-protected keys are skipped gracefully (no stdin in container)
    expect(text).toContain("2>/dev/null || true");
  });
});

describe("SSH sidecar host delivery", () => {
  test.each(["win32", "linux", "darwin"] as const)(
    "publishes supported socket endpoints on %s",
    async (platform) => {
      const config = await decodeConfig(platform);
      const command = commandText(config);
      expect(config.storage).toEqual(["/run/lando/ssh-agent"]);
      expect(config.environment?.SSH_AUTH_SOCK).toBe("/run/lando/ssh-agent/agent.sock");
      if (platform === "win32") {
        expect(config.mounts).toHaveLength(0);
        expect(command).not.toContain("/ssh-auth");
        expect(command).toEndWith(
          "exec socat UNIX-LISTEN:/run/lando/ssh-agent/agent.sock,fork,mode=0666 UNIX-CONNECT:/tmp/ssh-agent.sock",
        );
      } else {
        expect(config.mounts).toHaveLength(1);
        expect(command).toContain(
          "(socat UNIX-LISTEN:/run/lando/ssh-agent/agent.sock,fork,mode=0666 UNIX-CONNECT:/tmp/ssh-agent.sock &)",
        );
        expect(command).toEndWith(
          "exec socat UNIX-LISTEN:/ssh-auth/ssh-agent.sock,fork,mode=0666 UNIX-CONNECT:/tmp/ssh-agent.sock",
        );
      }
      expect(command).toContain("rm -f /run/lando/ssh-agent/agent.sock /tmp/ssh-agent.sock");
    },
  );
});
