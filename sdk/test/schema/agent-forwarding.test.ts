import { expect, test } from "bun:test";
import * as Contracts from "@lando/sdk/schema";
import { Result, Schema, Struct } from "effect";

test("AgentSocketBridgeResult decodes bind-directory and volume members", () => {
  // Given
  const inputs: ReadonlyArray<Contracts.AgentSocketBridgeResult> = [
    { _tag: "bind-directory", directory: Contracts.AbsolutePath.make("/run/lando/agent-session") },
    { _tag: "volume", volume: "lando-agent-session" },
  ];
  // When
  const results: ReadonlyArray<Contracts.AgentSocketBridgeResult> = inputs.map((input) =>
    Schema.decodeUnknownSync(Contracts.AgentSocketBridgeResult)(input),
  );
  // Then
  expect(results).toEqual(inputs);
});

test("AgentSocketUpstream rejects a non-integer port", () => {
  // Given
  const input = { _tag: "loopback-tcp", port: 1234.5 };
  // When
  const result = Schema.decodeUnknownResult(Contracts.AgentSocketUpstream)(input);
  // Then
  expect(Result.isFailure(result)).toBe(true);
});

test("AgentSocketBridgeInput preserves app identity, kind and upstream", () => {
  // Given
  const input: Contracts.AgentSocketBridgeInput = {
    appId: Contracts.AppId.make("myapp"),
    appRoot: Contracts.AbsolutePath.make("/apps/myapp"),
    sessionId: "session-123",
    kind: "ssh",
    upstream: { _tag: "loopback-tcp", port: 1234, token: "broker-token" },
    socketName: "agent.sock",
  };
  // When
  const result = Schema.decodeUnknownSync(Contracts.AgentSocketBridgeInput)(input);
  // Then
  expect(result).toEqual(input);
});

test.each(["bind-directory", "guest-bridge", "volume-relay"])(
  "provider agentSocket accepts %s delivery",
  (delivery) => {
    // Given
    const input = { agentSocket: { delivery } };
    expect(Contracts.ProviderCapabilities.fields).toHaveProperty("agentSocket");
    // When
    const result = Schema.decodeUnknownSync(
      Schema.Struct(Struct.pick(Contracts.ProviderCapabilities.fields, ["agentSocket"])),
    )(input);
    // Then
    expect(result).toEqual(input);
  },
);

test("agent forwarding publishes schemas and stable container locations", () => {
  // Given
  const schemas = [
    Contracts.SshAgentConfig,
    Contracts.GpgAgentConfig,
    Contracts.AgentSocketKind,
    Contracts.AgentSocketDelivery,
    Contracts.AgentSocketProviderCapabilities,
    Contracts.AgentSocketUpstream,
    Contracts.AgentSocketBridgeInput,
    Contracts.AgentSocketBridgeResult,
    Contracts.SecretStoreContribution,
  ];
  for (const schema of schemas) {
    expect(Contracts.getJsonSchemaWithDeprecations(schema).$schema).toBe(
      "https://json-schema.org/draft/2020-12/schema",
    );
  }
  expect(Contracts.AGENT_SOCKET_CONTAINER_DIR).toEqual({
    ssh: "/run/lando/ssh-agent",
    gpg: "/run/lando/gpg-agent",
  });
  expect(Contracts.SSH_AGENT_SOCKET_NAME).toBe("agent.sock");
  expect(Contracts.GPG_AGENT_SOCKET_NAME).toBe("S.gpg-agent");
});

test("agent forwarding schemas describe every field without exemptions", () => {
  const issues = Contracts.validatePublicSchemaAnnotations(
    {
      SshAgentConfig: Contracts.SshAgentConfig,
      GpgAgentConfig: Contracts.GpgAgentConfig,
      AgentSocketKind: Contracts.AgentSocketKind,
      AgentSocketDelivery: Contracts.AgentSocketDelivery,
      AgentSocketProviderCapabilities: Contracts.AgentSocketProviderCapabilities,
      AgentSocketUpstream: Contracts.AgentSocketUpstream,
      AgentSocketBridgeInput: Contracts.AgentSocketBridgeInput,
      AgentSocketBridgeResult: Contracts.AgentSocketBridgeResult,
      SecretStoreContribution: Contracts.SecretStoreContribution,
    },
    {
      topLevel: new Set([
        "SshAgentConfig",
        "GpgAgentConfig",
        "AgentSocketKind",
        "AgentSocketDelivery",
        "AgentSocketProviderCapabilities",
        "AgentSocketUpstream",
        "AgentSocketBridgeInput",
        "AgentSocketBridgeResult",
        "SecretStoreContribution",
      ]),
    },
  );
  expect(issues).toEqual([]);
});
