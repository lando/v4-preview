/**
 * SSH agent sidecar global service.
 *
 * Loads default host key files and publishes the agent inside the managed runtime.
 */
import { stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { type LandoPaths, expandHostHomePath, makeLandoPaths } from "@lando/paths";
import { ServiceConfig } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import {
  SSH_AGENT_DIRECTORY,
  SSH_AGENT_HOST_DIRECTORY,
  SSH_AGENT_HOST_SOCKET,
  SSH_AGENT_SOCKET,
} from "./socket.ts";

const SSH_KEY_SOURCE = "~/.ssh";

const createSshAgentServiceConfig = (paths: LandoPaths, hasHostKeys: boolean): ServiceConfig => {
  // Native Windows bind mounts cannot carry Unix-domain sockets. The managed
  // provider delivers the agent through its shared runtime volume instead.
  const publishesHostSocket = paths.platform !== "win32";
  return Schema.decodeUnknownSync(ServiceConfig)({
    type: "compose",
    appMount: false,
    image: "alpine:3.20",
    // The build downloads packages, so it needs the CAs a network that re-signs HTTPS uses.
    tls: { ca: { inherit: true } },
    // Bake the tools into the image so sidecar starts never need the network.
    build: {
      artifact: [{ run: "apk add --no-cache openssh-client socat", user: "root" }],
    },
    // The sidecar keeps no per-user state, so there is no home to persist.
    home: false,
    readiness: {
      kind: "command",
      command: [
        "sh",
        "-c",
        'output=$(LC_ALL=C ssh-add -l 2>&1); code=$?; [ "$code" -eq 0 ] || { [ "$code" -eq 1 ] && [ "$output" = "The agent has no identities." ]; }',
      ],
      intervalSeconds: 0.5,
      timeoutSeconds: 5,
      startPeriodSeconds: 25,
      retries: 2,
    },
    command: [
      "sh",
      "-c",
      [
        ...(publishesHostSocket ? [`mkdir -p ${SSH_AGENT_HOST_DIRECTORY}`] : []),
        `chmod 755 ${SSH_AGENT_DIRECTORY}`,
        `rm -f ${SSH_AGENT_SOCKET} /tmp/ssh-agent.sock${publishesHostSocket ? ` ${SSH_AGENT_HOST_SOCKET}` : ""}`,
        "eval $(ssh-agent -s -a /tmp/ssh-agent.sock)",
        // Load host keys from ~/.ssh
        // ssh-add without args loads id_rsa, id_dsa, id_ecdsa, id_ed25519
        // Skip passphrase-protected keys gracefully (no stdin in container)
        "(ssh-add 2>/dev/null || true)",
        // ssh-agent checks peer UIDs even with 0666 permissions; socat connects as the agent's owner.
        ...(publishesHostSocket
          ? [
              `(socat UNIX-LISTEN:${SSH_AGENT_SOCKET},fork,mode=0666 UNIX-CONNECT:/tmp/ssh-agent.sock &)`,
              `exec socat UNIX-LISTEN:${SSH_AGENT_HOST_SOCKET},fork,mode=0666 UNIX-CONNECT:/tmp/ssh-agent.sock`,
            ]
          : [`exec socat UNIX-LISTEN:${SSH_AGENT_SOCKET},fork,mode=0666 UNIX-CONNECT:/tmp/ssh-agent.sock`]),
      ].join(" && "),
    ],
    storage: [SSH_AGENT_DIRECTORY],
    mounts: [
      ...(publishesHostSocket
        ? [
            {
              type: "bind",
              source: join(paths.roots.userDataRoot, "ssh"),
              target: SSH_AGENT_HOST_DIRECTORY,
              readOnly: false,
            },
          ]
        : []),
      ...(hasHostKeys
        ? [
            {
              type: "bind",
              source: SSH_KEY_SOURCE,
              target: "/root/.ssh",
              readOnly: true,
              createHostPath: false,
            },
          ]
        : []),
    ],
    environment: {
      SSH_AUTH_SOCK: SSH_AGENT_SOCKET,
    },
  });
};

/**
 * Default export: an Effect that yields the SSH agent sidecar global `ServiceConfig`.
 * The global-service loader runs this Effect and decodes the result.
 */
export const loadSshAgentServiceConfig = Effect.fnUntraced(function* (paths?: LandoPaths, home?: string) {
  const source = expandHostHomePath(SSH_KEY_SOURCE, home);
  const hasHostKeys =
    isAbsolute(source) &&
    (yield* Effect.tryPromise(() => stat(source)).pipe(
      Effect.map((stats) => stats.isDirectory()),
      Effect.orElseSucceed(() => false),
    ));
  return createSshAgentServiceConfig(paths ?? makeLandoPaths(), hasHostKeys);
});

export default loadSshAgentServiceConfig();
