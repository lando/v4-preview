import { describe, expect, test } from "bun:test";

import {
  AGENT_CONTEXT_ENV_ALLOWLIST,
  AGENT_ENV_DISABLE_ENV_VAR,
  type HostEnv,
  filterHostProxyEnv,
  isAgentEnvForwardingDisabled,
  resolveAgentContextEnv,
  resolveAgentEnvAllowlist,
  resolveForwardedAgentEnvNames,
  withAgentContextEnv,
} from "../../src/config/agent-env.ts";

describe("agent-context env allowlist", () => {
  test("is exactly the built-in names, in order", () => {
    expect([...AGENT_CONTEXT_ENV_ALLOWLIST]).toEqual([
      "CLAUDECODE",
      "CLAUDE_CODE",
      "CLAUDE_CODE_IS_COWORK",
      "CURSOR_AGENT",
      "OPENCODE",
      "OPENCODE_CLIENT",
      "COPILOT_CLI",
      "GEMINI_CLI",
      "CODEX_SANDBOX",
      "CODEX_CI",
      "AUGMENT_AGENT",
      "ANTIGRAVITY_AGENT",
      "PI_CODING_AGENT",
      "CLINE_ACTIVE",
      "GOOSE_TERMINAL",
      "OPENCLAW_SHELL",
      "GROK_AGENT",
      "AI_AGENT",
      "AGENT",
      "CI",
    ]);
  });
});

const contextEnv = (hostEnv: HostEnv) => resolveAgentContextEnv(hostEnv, AGENT_CONTEXT_ENV_ALLOWLIST);
const withContextEnv = (
  explicitEnv: Record<string, string> | undefined,
  hostEnv: HostEnv,
  options: { readonly lowerThanEnv?: Record<string, string> } = {},
) => withAgentContextEnv(explicitEnv, hostEnv, { allowlist: AGENT_CONTEXT_ENV_ALLOWLIST, ...options });

describe("resolveAgentContextEnv — presence-gated selection", () => {
  test.each([
    "CLAUDE_CODE_IS_COWORK",
    "OPENCODE_CLIENT",
    "CODEX_SANDBOX",
    "CODEX_CI",
    "AUGMENT_AGENT",
    "ANTIGRAVITY_AGENT",
    "PI_CODING_AGENT",
    "CLINE_ACTIVE",
    "GOOSE_TERMINAL",
    "OPENCLAW_SHELL",
    "AI_AGENT",
  ])("forwards %s without forwarding adjacent secret or session names", (name) => {
    const host = { [name]: "present", [`${name}_TOKEN`]: "secret", [`${name}_SESSION`]: "/private/path" };
    expect(contextEnv(host)).toEqual({ [name]: "present" });
    expect(filterHostProxyEnv(host)).toEqual({ [name]: "present" });
  });

  test("forwards only allowlisted names that are set in the host env", () => {
    const resolved = contextEnv({
      CLAUDECODE: "1",
      CI: "true",
      HOME: "/home/aaron",
      SECRET_TOKEN: "shh",
    });
    expect(resolved).toEqual({ CLAUDECODE: "1", CI: "true" });
  });

  test("unset allowlisted names inject nothing (no empty-string vars)", () => {
    const resolved = contextEnv({ CLAUDECODE: undefined, AGENT: "codex" });
    expect(Object.hasOwn(resolved, "CLAUDECODE")).toBe(false);
    expect(resolved).toEqual({ AGENT: "codex" });
  });

  test("a set-but-empty allowlisted value is present (set, not unset)", () => {
    const resolved = contextEnv({ CI: "" });
    expect(Object.hasOwn(resolved, "CI")).toBe(true);
    expect(resolved.CI).toBe("");
  });

  test("never forwards a host name outside the allowlist", () => {
    const resolved = contextEnv({ CLAUDE_SECRET: "x", ANTHROPIC_API_KEY: "y" });
    expect(resolved).toEqual({});
  });

  test("forwards GROK_AGENT only when the host value is exactly 1", () => {
    expect(contextEnv({ GROK_AGENT: "1" })).toEqual({ GROK_AGENT: "1" });
    expect(filterHostProxyEnv({ GROK_AGENT: "1" })).toEqual({ GROK_AGENT: "1" });
  });

  test("drops GROK_AGENT when the host value is a definition name or path", () => {
    expect(contextEnv({ GROK_AGENT: "my-agent" })).toEqual({});
    expect(contextEnv({ GROK_AGENT: "/home/aaron/.grok/agents/dev" })).toEqual({});
    expect(filterHostProxyEnv({ GROK_AGENT: "my-agent" })).toEqual({});
    expect(filterHostProxyEnv({ GROK_AGENT: "/home/aaron/.grok/agents/dev" })).toEqual({});
  });

  test("reads fresh from the passed host env each call (never cached)", () => {
    expect(contextEnv({ OPENCODE: "1" })).toEqual({ OPENCODE: "1" });
    expect(contextEnv({ OPENCODE: undefined })).toEqual({});
  });
});

describe("withAgentContextEnv — lowest-precedence merge", () => {
  test("explicit env always wins over a forwarded agent value", () => {
    const merged = withContextEnv({ CI: "explicit" }, { CI: "host", CLAUDECODE: "1" });
    expect(merged).toEqual({ CI: "explicit", CLAUDECODE: "1" });
  });

  test("service-declared env wins over a forwarded agent value", () => {
    const merged = withContextEnv(
      undefined,
      { CI: "host", CLAUDECODE: "1" },
      { lowerThanEnv: { CI: "service" } },
    );
    expect(merged).toEqual({ CLAUDECODE: "1" });
  });

  test("explicit env still wins when service env also declares the marker", () => {
    const merged = withContextEnv(
      { CI: "explicit" },
      { CI: "host", CLAUDECODE: "1" },
      { lowerThanEnv: { CI: "service" } },
    );
    expect(merged).toEqual({ CI: "explicit", CLAUDECODE: "1" });
  });

  test("forwarded markers fill in where explicit env is silent", () => {
    const merged = withContextEnv({ APP_ENV: "dev" }, { AGENT: "codex" });
    expect(merged).toEqual({ APP_ENV: "dev", AGENT: "codex" });
  });

  test("returns undefined when nothing is forwarded and no explicit env is given", () => {
    expect(withContextEnv(undefined, { HOME: "/home/aaron" })).toBeUndefined();
    expect(withContextEnv({}, {})).toBeUndefined();
  });

  test("returns explicit env unchanged when no markers are present", () => {
    expect(withContextEnv({ PORT: "8080" }, { HOME: "/home/aaron" })).toEqual({ PORT: "8080" });
  });
});

describe("isAgentEnvForwardingDisabled — master switch / opt-out / per-invocation", () => {
  test("disabled when global enabled is false", () => {
    expect(isAgentEnvForwardingDisabled({ enabled: false }, {})).toBe(true);
  });

  test("disabled when LANDO_AGENT_ENV=0 for a single invocation", () => {
    expect(AGENT_ENV_DISABLE_ENV_VAR).toBe("LANDO_AGENT_ENV");
    expect(isAgentEnvForwardingDisabled({}, { LANDO_AGENT_ENV: "0" })).toBe(true);
  });

  test("enabled by default and for any non-zero LANDO_AGENT_ENV value", () => {
    expect(isAgentEnvForwardingDisabled({}, {})).toBe(false);
    expect(isAgentEnvForwardingDisabled({ enabled: true }, { LANDO_AGENT_ENV: "1" })).toBe(false);
  });
});

describe("resolveAgentEnvAllowlist — built-ins + allow − deny with disable short-circuits", () => {
  test("returns the built-in allowlist when no policy is configured", () => {
    expect([...resolveAgentEnvAllowlist({}, {})]).toEqual([...AGENT_CONTEXT_ENV_ALLOWLIST]);
  });

  test("adds allow names after the built-ins and removes deny names", () => {
    const resolved = resolveAgentEnvAllowlist({ allow: ["FOO_TOKEN"], deny: ["CI"] }, {});
    expect(resolved).toContain("FOO_TOKEN");
    expect(resolved).not.toContain("CI");
    expect(resolved).toContain("CLAUDECODE");
    expect(resolved[resolved.length - 1]).toBe("FOO_TOKEN");
  });

  test("deny wins over allow for the same name", () => {
    expect(resolveAgentEnvAllowlist({ allow: ["CI"], deny: ["CI"] }, {})).not.toContain("CI");
  });

  test("returns an empty allowlist when forwarding is disabled by any switch", () => {
    expect(resolveAgentEnvAllowlist({ enabled: false, allow: ["FOO"] }, {})).toEqual([]);
    expect(resolveAgentEnvAllowlist({}, { LANDO_AGENT_ENV: "0" })).toEqual([]);
  });

  test("never contains duplicates when an allow name repeats a built-in", () => {
    const resolved = resolveAgentEnvAllowlist({ allow: ["CI"] }, {});
    expect(resolved.filter((name) => name === "CI")).toHaveLength(1);
  });
});

describe("resolveForwardedAgentEnvNames — names present on the host and so forwarded", () => {
  test("returns only allowlisted names that are set on the host", () => {
    expect(resolveForwardedAgentEnvNames({}, { CLAUDECODE: "1", CI: "true", HOME: "/home/aaron" })).toEqual([
      "CLAUDECODE",
      "CI",
    ]);
  });

  test("includes allow extras that are present and omits deny names even when set", () => {
    expect(
      resolveForwardedAgentEnvNames({ allow: ["FOO_TOKEN"], deny: ["CI"] }, { CI: "true", FOO_TOKEN: "tok" }),
    ).toEqual(["FOO_TOKEN"]);
  });

  test("omits GROK_AGENT when the host value is not exactly 1", () => {
    expect(resolveForwardedAgentEnvNames({}, { GROK_AGENT: "1", CLAUDECODE: "1" })).toEqual([
      "CLAUDECODE",
      "GROK_AGENT",
    ]);
    expect(resolveForwardedAgentEnvNames({}, { GROK_AGENT: "/tmp/agent.json", CLAUDECODE: "1" })).toEqual([
      "CLAUDECODE",
    ]);
  });

  test("returns empty when forwarding is disabled", () => {
    expect(resolveForwardedAgentEnvNames({ enabled: false }, { CI: "true" })).toEqual([]);
    expect(resolveForwardedAgentEnvNames({}, { LANDO_AGENT_ENV: "0", CI: "true" })).toEqual([]);
  });
});

describe("filterHostProxyEnv — shim filter with agent-context append", () => {
  test("keeps locale and agent context but rejects container LANDO_*", () => {
    const filtered = filterHostProxyEnv({
      LANDO_APP_NAME: "demo",
      LANDO_HOST_PROXY_TOKEN: "tok",
      LANDO_HOST_PROXY_SESSION: "session",
      LANDO_HOST_PROXY_SOCKET: "/run/lando/host-proxy.sock",
      LANDO_HOST_PROXY_URL: "http://127.0.0.1:1234",
      LANDO_HOST_PROXY_APP: "demo",
      LANDO_HOST_PROXY_TRANSPORT: "unix-socket",
      LANDO_HOST_PROXY_DEPTH: "7",
      LC_ALL: "en_US.UTF-8",
      LANG: "en_US.UTF-8",
      TERM: "xterm-256color",
      CLAUDECODE: "1",
      CI: "true",
      HOME: "/home/aaron",
      PATH: "/usr/bin",
      SECRET_TOKEN: "shh",
    });
    expect(filtered).toEqual({
      LC_ALL: "en_US.UTF-8",
      LANG: "en_US.UTF-8",
      TERM: "xterm-256color",
      CLAUDECODE: "1",
      CI: "true",
    });
  });

  test("drops container-leaked env that is neither a shim prefix/name nor an agent marker", () => {
    const filtered = filterHostProxyEnv({ HOME: "/root", AWS_SECRET_ACCESS_KEY: "leak" });
    expect(filtered).toEqual({});
  });

  test("does not forward interactive TTY capability fingerprints beyond TERM", () => {
    const filtered = filterHostProxyEnv({
      TERM: "xterm-ghostty",
      COLORTERM: "truecolor",
      TERM_PROGRAM: "ghostty",
      TERM_PROGRAM_VERSION: "1.2.0",
      VTE_VERSION: "6003",
      WT_SESSION: "session-id",
      KONSOLE_VERSION: "230800",
      HOST_SECRET: "shh",
    });
    expect(filtered).toEqual({ TERM: "xterm-ghostty" });
  });

  test("skips unset values so no empty vars poison the host program", () => {
    const filtered = filterHostProxyEnv({ LANG: undefined, CI: "1" });
    expect(Object.hasOwn(filtered, "LANG")).toBe(false);
    expect(filtered).toEqual({ CI: "1" });
  });
});
