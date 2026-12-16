import { expect, test } from "bun:test";
import { podmanDoctor, podmanSocketUnavailable } from "@lando/container-runtime/podman/socket-guidance";
import { ContainerTransportError, runtimeRemediation } from "@lando/container-runtime/transport";
import { HostApprovalRequiredError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  buildBugReport,
  formatBugReport,
  renderJsonBugReport,
  renderPlainBugReport,
} from "../../src/cli/bug-report.ts";

test("approval refusals retain location lists in plain and JSON diagnostics", () => {
  const items = [
    { kind: "tooling-command", file: "/fixture/.lando.yml", path: ["tooling", "sample", "cmd"] },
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
  expect(renderPlainBugReport(report)).toContain("tooling-command — /fixture/.lando.yml#tooling.sample.cmd");
  expect(JSON.parse(renderJsonBugReport(report)).items).toEqual(items);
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

test("keeps the generic checks for an unrelated provider or a customized scoped command", () => {
  for (const cause of [
    { ...socketError.cause, providerId: "docker" },
    { ...socketError.cause, operation: "getStatus" },
    { ...socketError.cause, remediation: podmanDoctor.replace("=podman", "=podman --debug") },
  ]) {
    expectHumanAdvice({ ...socketError, cause }, [
      `${podmanSocketUnavailable} ${cause.remediation} ${runtimeRemediation}`,
    ]);
  }
});

test("does not replace a distinct transport check under the Podman advice", () => {
  const other = "Run `lando doctor --provider=lando` to inspect the managed runtime.";
  const error = {
    ...socketError.cause,
    cause: { ...socketError.cause.cause, message: "Transport failed.", remediation: other },
  };
  expectHumanAdvice(error, [`${podmanDoctor} ${other}`]);
});
