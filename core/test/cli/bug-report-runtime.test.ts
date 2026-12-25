import { expect, test } from "bun:test";
import { podmanDoctor, podmanSocketUnavailable } from "@lando/container-runtime/podman/socket-guidance";
import { ContainerTransportError, runtimeRemediation } from "@lando/container-runtime/transport";
import { rememberDeclined } from "@lando/engine/project-approval/declined";
import {
  HealthcheckTargetUnsupportedError,
  HostApprovalRequiredError,
  ProviderUnavailableError,
} from "@lando/sdk/errors";
import {
  buildBugReport,
  formatBugReport,
  renderJsonBugReport,
  renderPlainBugReport,
} from "../../src/cli/bug-report.ts";

test("approval refusals retain location lists in plain and JSON diagnostics", () => {
  const items = [
    {
      kind: "tooling-command",
      file: "/fixture/.lando.yml",
      path: ["tooling", "sample", "cmd"],
      detail: ["Run when you use `lando sample`", "    echo one", "    echo two"],
    },
  ] as const satisfies HostApprovalRequiredError["items"];
  const report = buildBugReport({
    error: new HostApprovalRequiredError({
      appRoot: "/fixture",
      items,
      message: "Review project host access.",
      remediation: "Run lando app:trust after review.",
    }),
    context: { commandId: "app:sample" },
    sourceEnv: {},
  });
  expect(renderPlainBugReport(report)).toContain(
    [
      "  Run when you use `lando sample`",
      "      echo one",
      "      echo two",
      "    from .lando.yml, tooling.sample.cmd",
    ].join("\n"),
  );
  expect(JSON.parse(renderJsonBugReport(report)).items).toEqual(items);
});

test("a terminal leaves out the items somebody just said no to, and JSON keeps them", () => {
  const error = new HostApprovalRequiredError({
    appRoot: "/fixture",
    items: [
      { kind: "tooling-command", file: "/fixture/.lando.yml", path: ["tooling"], detail: ["Run echo one"] },
    ],
    message: "You didn't approve this, so Lando didn't do it.",
    remediation: "Run the command again if you change your mind.",
  });
  const report = (rendererMode: "plain" | "json") =>
    formatBugReport({
      error,
      additionalErrors: [{ role: "cleanup", error }],
      context: { commandId: "app:start" },
      rendererMode,
      sourceEnv: {},
    });
  expect(report("plain")).toContain("Run echo one");
  rememberDeclined(error.items);
  expect(report("plain")).toContain("You didn't approve this");
  expect(report("plain")).not.toContain("Run echo one");
  expect(JSON.parse(report("json")).items).toEqual(error.items);
});

test("an unreachable runtime renders runtime guidance once without a bug-report instruction", () => {
  const error = new ProviderUnavailableError({
    providerId: "lando",
    remediation: `${runtimeRemediation} Run \`lando setup\` if the runtime is not installed or healthy.`,
    operation: "run",
    message: "The runtime is unavailable.",
    cause: new ContainerTransportError({
      kind: "connect",
      operation: "run",
      message: "Failed to connect to the container runtime socket.",
    }),
  });

  const report = buildBugReport({ error, context: { commandId: "db:import" }, sourceEnv: {} });
  const lines = renderPlainBugReport(report).split("\n");
  const remediation = lines.filter((line) => line.startsWith("  ↳ "));

  expect(lines.some((line) => line.includes("github.com"))).toBe(false);
  expect(remediation).toEqual([`  ↳ ${error.remediation}`]);
  expect(report.remediation).toBe(error.remediation);
});

const socketError = {
  _tag: "ProviderUnavailableError",
  providerId: "podman",
  operation: "capabilities",
  message: "Podman socket unavailable.",
  remediation: podmanSocketUnavailable,
  cause: {
    _tag: "ProviderUnavailableError",
    providerId: "podman",
    operation: "podman-api",
    message: "Failed to connect.",
    remediation: podmanDoctor,
    cause: new ContainerTransportError({
      kind: "connect",
      operation: "podman-api",
      message: "Failed to connect.",
    }),
  },
};
const context = { commandId: "app:info", cacheRoot: "/tmp/cache" };
const advice = (report: string) =>
  report
    .split("\n")
    .filter((line) => line.startsWith("  ↳ "))
    .map((line) => line.slice(4));

test("only human reports prefer the scoped socket check, including additional failures", () => {
  const input = {
    error: socketError,
    additionalErrors: [{ role: "cleanup" as const, error: socketError }],
    context,
    sourceEnv: {},
  };
  const report = buildBugReport(input);
  const lines = advice(renderPlainBugReport(report));
  expect(lines).toHaveLength(2);
  for (const line of lines) {
    expect(line).toContain("systemctl --user start podman.socket");
    expect(line).toContain("DOCKER_HOST");
    expect(line).toEndWith(podmanDoctor);
    expect(line.match(/lando doctor[^`]*/g)).toEqual(["lando doctor --provider=podman"]);
  }
  for (const rendererMode of ["plain", "lando", "verbose"] as const) {
    expect(advice(formatBugReport({ ...input, rendererMode }))).toEqual(lines);
  }
  const machine = `${podmanSocketUnavailable} ${podmanDoctor} ${runtimeRemediation}`;
  expect(report.remediation).toBe(machine);
  for (const json of [renderJsonBugReport(report), formatBugReport({ ...input, rendererMode: "json" })]) {
    const parsed = JSON.parse(json);
    expect(parsed.remediation).toBe(machine);
    expect(parsed.additionalErrors[0].remediation).toBe(machine);
    for (const line of lines) expect(json).not.toContain(line);
  }
});

const expectHumanAdvice = (error: unknown, expected: string[]) => {
  const input = { error, context, additionalErrors: [], sourceEnv: {} };
  expect(advice(renderPlainBugReport(buildBugReport(input)))).toEqual(expected);
  expect(advice(formatBugReport({ ...input, rendererMode: "plain" }))).toEqual(expected);
};

test.each([
  ["punctuation inside quoted commands", "Run `printf 'First. Last.'`.", "Run `printf 'First. Second.'`."],
  ["multiline scopes", "For app A:\n  Retry.", "For app B:\n  Retry."],
  ["retries after different actions", "Check the proxy. Retry.", "Install the root CA. Retry."],
  ["significant command whitespace", "Run `printf 'a b'`.", "Run `printf 'a  b'`."],
  [
    "different checks",
    podmanDoctor,
    "Run `lando doctor --provider=docker` to inspect the Docker socket, then retry the failing command.",
  ],
])("preserves %s as complete blocks", (_name, first, second) => {
  const error = {
    _tag: "OuterError",
    message: "First failure.",
    remediation: first,
    cause: { _tag: "InnerError", message: "Second failure.", remediation: second },
  };
  expectHumanAdvice(
    error,
    first.includes("\n") ? [...first.split("\n"), ...second.split("\n")] : [`${first} ${second}`],
  );
});

test("keeps the outer generic check for an unrelated provider or narrowed scoped command while dropping duplicate transport advice (#3407)", () => {
  for (const cause of [
    { ...socketError.cause, providerId: "docker" },
    { ...socketError.cause, remediation: podmanDoctor.replace("=podman", "=podman --section=proxy") },
  ]) {
    expectHumanAdvice({ ...socketError, cause }, [`${podmanSocketUnavailable} ${cause.remediation}`]);
  }
});

test("trims overlapping generic doctor advice for any same-provider operation and unreachable runtime chain (#3407)", () => {
  const podmanGetStatus = {
    ...socketError,
    cause: { ...socketError.cause, operation: "getStatus" },
  };
  expectHumanAdvice(podmanGetStatus, [
    "Ensure your user-installed Podman is running (e.g. `systemctl --user start podman.socket` on Linux). Verify the socket path or `DOCKER_HOST` env. Run `lando doctor --provider=podman` to inspect the Podman socket, then retry the failing command.",
  ]);

  const dockerUnreachable = new ProviderUnavailableError({
    providerId: "docker",
    operation: "getStatus",
    message: "Docker daemon is not reachable.",
    remediation:
      "Start Docker, then retry. Run `lando doctor --provider=docker` to see which endpoint Lando resolved and why.",
    cause: new ContainerTransportError({
      kind: "connect",
      operation: "getStatus",
      message: "Failed to connect to the container runtime socket.",
    }),
  });
  expectHumanAdvice(dockerUnreachable, [dockerUnreachable.remediation]);

  const landoUnreachable = new ProviderUnavailableError({
    providerId: "lando",
    operation: "capabilities",
    message: "Managed runtime is stopped.",
    remediation:
      "Run `lando setup` if the runtime is not installed; otherwise inspect it with `lando doctor`.",
    cause: new ContainerTransportError({
      kind: "connect",
      operation: "capabilities",
      message: "Failed to connect to the container runtime socket.",
    }),
  });
  expectHumanAdvice(landoUnreachable, [landoUnreachable.remediation]);
});

test("deduplicates inner remediation when all its sentences already appear in an outer error (#3407)", () => {
  const outer = {
    _tag: "OuterError",
    message: "Outer failure.",
    remediation:
      "Start the service (e.g. `systemctl --user start podman.socket`). Check `lando doctor` and retry.",
    cause: {
      _tag: "InnerError",
      message: "Inner failure.",
      remediation: "Check `lando doctor` and retry.",
    },
  };
  expectHumanAdvice(outer, [outer.remediation]);
});

test("does not replace a distinct transport check under the Podman advice", () => {
  const other = "Run `lando doctor --provider=lando` to inspect the managed runtime.";
  const error = {
    ...socketError.cause,
    cause: { ...socketError.cause.cause, message: "Transport failed.", remediation: other },
  };
  expectHumanAdvice(error, [`${podmanDoctor} ${other}`]);
});

test.each(["readiness", "healthcheck"] as const)(
  "human and JSON bug reports preserve probeRole=%s on HealthcheckTargetUnsupportedError (#3015)",
  (probeRole) => {
    const error = new HealthcheckTargetUnsupportedError({
      service: "web",
      probeRole,
      target: "host",
      message: `Provider "docker" does not support ${probeRole} target "host" for service "web".`,
      remediation: "Use target: service.",
    });
    const report = buildBugReport({ error, context, sourceEnv: {} });
    expect(renderPlainBugReport(report)).toContain(`probeRole: ${probeRole}`);
    expect(JSON.parse(renderJsonBugReport(report))).toMatchObject({
      code: "HealthcheckTargetUnsupportedError",
      probeRole,
      target: "host",
    });
  },
);

test("humanAdvice strips redundant generic doctor prompts across multi-cause chains while keeping distinct steps (#3407)", () => {
  const error = {
    _tag: "ProviderUnavailableError",
    providerId: "podman",
    message: "Podman unavailable.",
    remediation: "Start Podman first. Run `lando doctor` to check the runtime.",
    cause: {
      _tag: "ContainerTransportError",
      providerId: "podman",
      message: "Socket timed out.",
      remediation:
        "Verify `DOCKER_HOST` points at the socket. Run `lando doctor --provider=podman` to inspect the Podman socket, then retry.",
      cause: {
        _tag: "ContainerTransportError",
        message: "Connection refused.",
        remediation: "Check socket permissions. Run `lando doctor` to check your runtime.",
      },
    },
  };
  expectHumanAdvice(error, [
    "Start Podman first. Verify `DOCKER_HOST` points at the socket. Run `lando doctor --provider=podman` to inspect the Podman socket, then retry. Check socket permissions.",
  ]);
});

test("names the file outside the project that a refused event step leads to", () => {
  const report = buildBugReport({
    error: new HostApprovalRequiredError({
      appRoot: "/fixture",
      items: [
        {
          kind: "event-command",
          file: "/fixture/.lando.yml",
          path: ["events", "post-start", 0],
          detail: [
            "Run this Lando command after the app starts",
            "    db:import",
            "  dumps/shop.sql leads to /elsewhere/shop.sql, outside the project",
          ],
        },
      ],
      message: "Approval required.",
      remediation: "Run `lando app:trust`.",
    }),
    context: { commandId: "app:start" },
    sourceEnv: {},
  });
  expect(renderPlainBugReport(report)).toContain(
    "    dumps/shop.sql leads to /elsewhere/shop.sql, outside the project\n    from .lando.yml, events.post-start[0]",
  );
});

test("a refusal wraps in a terminal with its indentation kept, and stays whole in a pipe", () => {
  const line = `    echo ${"x".repeat(60)}   from .lando.yml, tooling.go.cmd`;
  const error = new HostApprovalRequiredError({
    appRoot: "/fixture",
    items: [
      {
        kind: "tooling-command",
        file: "/fixture/.lando.yml",
        path: ["tooling", "go", "cmd"],
        detail: ["Run when you use `lando go`", line],
      },
    ],
    message: "Approval required.",
    remediation: "Run `lando app:trust`.",
  });
  const report = (isTTY: boolean) =>
    formatBugReport({
      error,
      additionalErrors: [],
      context: { commandId: "app:go" },
      rendererMode: "plain",
      sourceEnv: {},
      io: { isTTY, terminalColumns: 50 },
    }).split("\n");
  expect(report(false)).toContain(`  ${line}`);
  const shown = report(true);
  expect(shown.filter((row) => /^ {0,4}from /u.test(row))).toEqual(["    from .lando.yml, tooling.go.cmd"]);
  expect(shown.filter((row) => row.includes("from "))).toHaveLength(2);
});
