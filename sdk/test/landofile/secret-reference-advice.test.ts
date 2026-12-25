import { expect, test } from "bun:test";
import { override } from "@lando/sdk/landofile";
import { unsupportedSecretReference } from "@lando/sdk/landofile/execution-sites";
import { formatValidationIssuePath } from "@lando/sdk/schema";

const FILE_ADVICE =
  " To keep the value out of the environment, list '${secret:TOKEN}' under services.app.secrets, then read /run/secrets/TOKEN instead.";
const BUILD_SECRET = "Instead, list '${secret:TOKEN}' under services.app.build.secrets.";
const DOCKERFILE_ADVICE = `${BUILD_SECRET} Then write RUN --mount=type=secret,id=TOKEN in the Dockerfile and read /run/secrets/TOKEN in that instruction. The value never reaches the image.`;
const STEP_ADVICE = `${BUILD_SECRET} Then write $(cat /run/secrets/TOKEN) in the step. The value never reaches the image.`;

test.each([
  {
    path: ["services", "app", "build", "args", "TOKEN"],
    extra: " Build arguments can be recorded in image history.",
    suggestion: DOCKERFILE_ADVICE,
  },
  {
    path: ["services", "app", "build", "artifact", 0],
    extra: " Image build steps can be recorded in image history.",
    suggestion: STEP_ADVICE,
  },
  {
    path: ["services", "app", "build", "artifact"],
    extra: " Image build steps can be recorded in image history.",
    suggestion: STEP_ADVICE,
  },
  {
    path: ["services", "app", "build", "artifact", "run"],
    extra: " Image build steps can be recorded in image history.",
    suggestion: STEP_ADVICE,
  },
  {
    path: ["services", "app", "build", "app"],
    extra: "",
    suggestion: `Set services.app.environment.TOKEN to the \${secret:...} reference and write $TOKEN in the step. The step's shell reads it from the container environment.${FILE_ADVICE}`,
  },
  {
    path: ["services", "app", "build", "app", "run"],
    extra: "",
    suggestion: `Set services.app.environment.TOKEN to the \${secret:...} reference and write $TOKEN in the step. The step's shell reads it from the container environment.${FILE_ADVICE}`,
  },
  {
    path: ["services", "app", "build", "app", 0],
    extra: "",
    suggestion: `Set services.app.environment.TOKEN to the \${secret:...} reference and write $TOKEN in the step. The step's shell reads it from the container environment.${FILE_ADVICE}`,
  },
  {
    path: ["services", "app", "build", "prepare", 0],
    extra: "",
    suggestion: `Set services.app.environment.TOKEN to the \${secret:...} reference and write $TOKEN in the step. The step's shell reads it from the container environment.${FILE_ADVICE}`,
  },
  {
    path: ["tooling", "task"],
    extra: "",
    suggestion:
      "Use the object form: set tooling.task.cmd to this command with $TOKEN in place of the reference, and tooling.task.env.TOKEN to the ${secret:...} reference. The shell reads it when the task runs.",
  },
  {
    path: ["tooling", "task", "cmd"],
    extra: "",
    suggestion:
      "Set tooling.task.env.TOKEN to the ${secret:...} reference and write $TOKEN in the command. The shell reads it when the task runs.",
  },
  {
    path: ["services", "app", "build", "app", "user"],
    extra: "",
    suggestion: expect.stringContaining("$${secret:...}"),
  },
  {
    path: ["services", "app", "build", "app", 0, "run"],
    extra: "",
    suggestion: `Set services.app.environment.TOKEN to the \${secret:...} reference and write $TOKEN in the step. The step's shell reads it from the container environment.${FILE_ADVICE}`,
  },
  {
    path: ["tooling", "task", "cmds", 0],
    extra: "",
    suggestion:
      "Set tooling.task.env.TOKEN to the ${secret:...} reference and write $TOKEN in the command. The shell reads it when the task runs.",
  },
  {
    path: ["tooling", "task", "cmds", 0, "cmd"],
    extra: "",
    suggestion:
      "Set tooling.task.cmds[0].env.TOKEN to the ${secret:...} reference and write $TOKEN in the command. The shell reads it when the step runs.",
  },
  {
    path: ["tooling", "task", "cmd", 0],
    extra: "",
    suggestion:
      "Set tooling.task.env.TOKEN to the ${secret:...} reference and read TOKEN from the environment in your program, or use a string cmd that reads $TOKEN. Array commands run without a shell.",
  },
  {
    path: ["events", "post-start", 0],
    extra: "",
    suggestion:
      "Use the object form: set events.post-start[0].cmd to this command with $TOKEN in place of the reference, and events.post-start[0].env.TOKEN to the ${secret:...} reference. The shell reads it when the step runs.",
  },
  {
    path: ["events", "post-start", 0, "cmd"],
    extra: "",
    suggestion:
      "Set events.post-start[0].env.TOKEN to the ${secret:...} reference and write $TOKEN in the step's cmd.",
  },
  {
    path: ["events", "post-start", 0, "defer"],
    extra: "",
    suggestion:
      "Set events.post-start[0].env.TOKEN to the ${secret:...} reference and write $TOKEN in the step's deferred command.",
  },
  {
    path: ["services", "app", "build", "dockerfile_inline"],
    extra: " Dockerfile instructions can be recorded in image history.",
    suggestion: DOCKERFILE_ADVICE,
  },
  {
    path: ["services", "app", "command"],
    extra: "",
    suggestion: `Set services.app.environment.TOKEN to the \${secret:...} reference. Write $TOKEN in the command when the service type runs that string as a shell script. On type: compose, the string is split into arguments and is not a shell, so write sh -c with $TOKEN inside one quoted argument.${FILE_ADVICE} If services.app sets from, set environment.TOKEN on the parent service it names instead.`,
  },
  {
    path: ["services", "app", "command", 0],
    extra: "",
    suggestion: `Set services.app.environment.TOKEN to the \${secret:...} reference. Array commands run without a shell, so read TOKEN from the environment in your program, or use a string command that reads $TOKEN. On type: compose, a string command is split into arguments too, so write sh -c with $TOKEN inside one quoted argument.${FILE_ADVICE} If services.app sets from, set environment.TOKEN on the parent service it names instead.`,
  },
  {
    path: ["services", "app", "entrypoint"],
    extra: "",
    suggestion:
      "Set services.app.environment.TOKEN to the ${secret:...} reference and read TOKEN from the environment in your program. A string entrypoint is one program name, not a shell. On type: compose it is split into arguments, so use sh -c with $TOKEN inside one quoted argument when you need a shell.",
  },
  {
    path: ["services", "app", "type"],
    extra: "",
    suggestion: expect.stringContaining("$${secret:...}"),
  },
  {
    path: ["services", "app", "healthcheck", "command"],
    extra: "",
    suggestion: `Set services.app.environment.TOKEN to the \${secret:...} reference and write $TOKEN in a string healthcheck command. A list command runs without a shell, so the program must read TOKEN from its environment.${FILE_ADVICE}`,
  },
  {
    path: ["services", "app", "schedule", 0, "run"],
    extra: "",
    suggestion:
      "Set services.app.environment.TOKEN to the ${secret:...} reference and write $TOKEN in a string run. A list run executes without a shell, so the program must read TOKEN from its environment. The job command is recorded in the sidecar's container configuration, so a secret must not be written in it.",
  },
  {
    path: ["services", "app", "schedule", 0, "run", 1],
    extra: "",
    suggestion:
      "Set services.app.environment.TOKEN to the ${secret:...} reference and write $TOKEN in a string run. A list run executes without a shell, so the program must read TOKEN from its environment. The job command is recorded in the sidecar's container configuration, so a secret must not be written in it.",
  },
  {
    path: ["services", "app", "readiness", "command"],
    extra: "",
    suggestion: `Set services.app.environment.TOKEN to the \${secret:...} reference and write $TOKEN in a string readiness command. A list command runs without a shell, so the program must read TOKEN from its environment.${FILE_ADVICE} A readiness probe with target: host runs on the host and receives no secret binding.`,
  },
  {
    path: ["services", "app", "readiness", "user"],
    extra: "",
    suggestion: expect.stringContaining("$${secret:...}"),
  },
  {
    path: ["services", "app", "healthcheck", "interval"],
    extra: "",
    suggestion: expect.stringContaining("$${secret:...}"),
  },
  ...[["command"], ["raw", 0], ["flags", "TOKEN"], ["args", "TOKEN"]].map((suffix) => ({
    path: ["events", "post-start", 0, ...suffix],
    extra: "",
    suggestion:
      "Lando command inputs cannot carry secrets. Move the work into a cmd step with the secret in that step's env.",
  })),
  {
    path: ["tooling", "task", "vars", "token", "sh"],
    extra: "",
    suggestion:
      "Set tooling.task.vars.token.env.TOKEN to the ${secret:...} reference and write $TOKEN in the var command. The var command does not receive the task's env. Set sensitive: true on the var when its output is secret.",
  },
] as const)("provides site-aware guidance at $path", ({ path, extra, suggestion }) => {
  // Given an authored secret at an unsupported site.
  const reference = "TOKEN";
  // When
  const diagnostic = unsupportedSecretReference({
    path,
    references: [reference],
    value: "${secret:TOKEN}",
  });
  // Then
  expect(diagnostic).toEqual({
    message: `Secret references are not supported at ${formatValidationIssuePath(path)}.${extra}`,
    suggestion,
  });
});

test.each([
  { name: "service", document: { tooling: { task: { vars: { token: { service: "app" } } } } } },
  { name: "host", document: { tooling: { task: { vars: { token: { service: ":host" } } } } } },
  { name: "inherited", document: { toolingDefaults: { service: "app" } } },
])("points a $name var command at its own env", ({ document }) => {
  // Given a secret written in a var command whose target varies.
  const diagnostic = unsupportedSecretReference({
    path: ["tooling", "task", "vars", "token", "sh"],
    references: ["TOKEN"],
    value: "echo ${secret:TOKEN}",
    document,
  });
  // Then the binding is the var's own env on every target.
  expect(diagnostic.suggestion).toContain("tooling.task.vars.token.env.TOKEN");
  expect(diagnostic.suggestion).not.toContain("services.app.environment.TOKEN");
  expect(diagnostic.suggestion).toContain("sensitive: true");
});

test("gives host-readiness advice that moves the probe into the service", () => {
  const path = ["services", "app", "readiness", "command"];
  const host = unsupportedSecretReference({
    path,
    references: ["TOKEN"],
    value: "echo ${secret:TOKEN}",
    document: { services: { app: { readiness: { target: "host" } } } },
  });
  expect(host.suggestion).toContain("on the host");
  expect(host.suggestion).toContain("target: service");
  expect(host.suggestion).toContain("services.app.environment.TOKEN");

  const service = unsupportedSecretReference({
    path,
    references: ["TOKEN"],
    value: "echo ${secret:TOKEN}",
    document: { services: { app: { readiness: { target: "service" } } } },
  });
  expect(service.suggestion).toContain("string readiness command");

  for (const document of [
    { services: { app: {} } },
    { services: { app: { readiness: { target: "{{ env.PROBE_TARGET }}" } } } },
  ]) {
    const unresolved = unsupportedSecretReference({
      path,
      references: ["TOKEN"],
      value: "echo ${secret:TOKEN}",
      document,
    });
    expect(unresolved.suggestion).toContain("string readiness command");
    expect(unresolved.suggestion).toContain("target: host runs on the host");
  }

  const healthcheck = unsupportedSecretReference({
    path: ["services", "app", "healthcheck", "command"],
    references: ["TOKEN"],
    value: "echo ${secret:TOKEN}",
    document: { services: { app: {} } },
  });
  expect(healthcheck.suggestion).not.toContain("target: host");
});

test.each([
  [
    "command",
    "compose",
    `Set services.app.environment.TOKEN to the \${secret:...} reference. On type: compose, the string is split into arguments and is not a shell, so write sh -c with $TOKEN inside one quoted argument.${FILE_ADVICE}`,
  ],
  [
    "command",
    "node",
    `Set services.app.environment.TOKEN to the \${secret:...} reference. Write $TOKEN in the command. The service type runs that string as a shell script.${FILE_ADVICE}`,
  ],
  [
    "command",
    "{{ env.SERVICE_TYPE }}",
    `Set services.app.environment.TOKEN to the \${secret:...} reference. Write $TOKEN in the command when the service type runs that string as a shell script. On type: compose, the string is split into arguments and is not a shell, so write sh -c with $TOKEN inside one quoted argument.${FILE_ADVICE}`,
  ],
  [
    "entrypoint",
    "compose",
    "Set services.app.environment.TOKEN to the ${secret:...} reference and read TOKEN from the environment in your program. On type: compose it is split into arguments, so use sh -c with $TOKEN inside one quoted argument when you need a shell.",
  ],
  [
    "entrypoint",
    "node",
    "Set services.app.environment.TOKEN to the ${secret:...} reference and read TOKEN from the environment in your program. A string entrypoint is one program name, not a shell.",
  ],
  [
    "entrypoint",
    "{{ env.SERVICE_TYPE }}",
    "Set services.app.environment.TOKEN to the ${secret:...} reference and read TOKEN from the environment in your program. A string entrypoint is one program name, not a shell. On type: compose it is split into arguments, so use sh -c with $TOKEN inside one quoted argument when you need a shell.",
  ],
])("gives only the verified instruction for %s on %s", (field, type, suggestion) => {
  const result = unsupportedSecretReference({
    path: ["services", "app", field],
    references: ["TOKEN"],
    value: "echo ${secret:TOKEN}",
    document: { services: { app: { type } } },
    defaultServiceType: "node",
  });
  expect(result.suggestion).toBe(suggestion);
});

test.each([
  [
    ["services", "app", "build", "args", "MAP_KEY"],
    "op://Vault/Item/field",
    "${secret:op://Vault/Item/field}",
    "MAP_KEY",
  ],
  [["services", "app", "build", "args", 0], "db.pass", "TOKEN=prefix-${secret:db.pass}", "TOKEN"],
  [["services", "app", "build", "args", 0], "TOKEN", "bad-key=${secret:TOKEN}", "TOKEN"],
  [["services", "app", "build", "args", "bad-key"], "TOKEN", "${secret:TOKEN}", "TOKEN"],
  [["services", "app", "build", "args", "bad-key"], "TOKEN", "x=${secret:TOKEN}", "TOKEN"],
  [
    ["services", "app", "build", "args", "bad-key"],
    "op://Vault/Item/field",
    "${secret:op://Vault/Item/field}",
    "SECRET",
  ],
  [["services", "app", "command"], "TOKEN", "${secret:TOKEN}", "TOKEN"],
  [["services", "app", "command"], "op://Vault/Item/field", "${secret:op://Vault/Item/field}", "SECRET"],
  [["services", "app", "command"], "db.pass", "${secret:db.pass}", "SECRET"],
  [["services", "app", "command"], "LANDO_TOKEN", "${secret:LANDO_TOKEN}", "SECRET"],
  [["services", "app", "command"], "LANDO", "${secret:LANDO}", "SECRET"],
  [["services", "app", "build", "args", "LANDO_TOKEN"], "TOKEN", "${secret:TOKEN}", "TOKEN"],
] as const)("derives a safe environment name at %j for %s", (path, reference, value, name) => {
  // Given a map key, list assignment, or secret identifier.
  const buildArgument = path[2] === "build";
  // When
  const diagnostic = unsupportedSecretReference({
    path,
    references: [reference],
    value,
  });
  // Then
  expect(diagnostic.message).toBe(
    `Secret references are not supported at ${formatValidationIssuePath(path)}.${buildArgument ? " Build arguments can be recorded in image history." : ""}`,
  );
  for (const text of buildArgument
    ? [`\${secret:${reference}}`, "services.app.build.secrets", `--mount=type=secret,id=${name}`]
    : [`services.app.environment.${name}`, `$${name}`])
    expect(diagnostic.suggestion).toContain(text);
});

test.each([
  { form: "plain", from: "web" },
  { form: "!override", from: override("web") },
])("sends a derived service's command secret to its parent when from is $form", ({ from }) => {
  // When
  const { suggestion } = unsupportedSecretReference({
    path: ["services", "worker", "command"],
    references: ["TOKEN"],
    value: "run ${secret:TOKEN}",
    document: { services: { worker: { from, command: "run ${secret:TOKEN}" } } },
  });
  // Then
  expect(suggestion).toStartWith("Set environment.TOKEN on the parent service named by from to the");
});

test.each([
  {
    path: ["tooling", "task", "cmd"],
    suggestion:
      "Set tooling.task.env.TOKEN to {{ services.db.url }} and write $TOKEN in the command. The shell reads it when the task runs.",
  },
  {
    path: ["events", "post-start", 0],
    suggestion:
      "Use the object form: set events.post-start[0].cmd to this command with $TOKEN in place of the expression, and events.post-start[0].env.TOKEN to {{ services.db.url }}. The shell reads it when the step runs.",
  },
])("advice for an expression that reads a secret quotes it at $path", ({ path, suggestion }) => {
  const input = { path, references: ["TOKEN"], value: "", expression: "{{ services.db.url }}" };
  expect(unsupportedSecretReference(input).suggestion).toBe(suggestion);
});

test("advice for an expression in an image build declares the secret that holds it", () => {
  const { suggestion } = unsupportedSecretReference({
    path: ["services", "app", "build", "artifact", 0],
    references: ["TOKEN"],
    value: "",
    expression: "{{ services.db.creds.password }}",
  });
  expect(suggestion).toStartWith(
    "Instead, set secrets.TOKEN.content to {{ services.db.creds.password }} and list TOKEN under services.app.build.secrets. Then",
  );
});

test("advice for an expression in a service command says where a secret file holds it", () => {
  const { suggestion } = unsupportedSecretReference({
    path: ["services", "app", "command"],
    references: ["TOKEN"],
    value: "",
    expression: "{{ services.db.creds.password }}",
  });
  expect(suggestion).toContain(
    "To keep the value out of the environment, set secrets.TOKEN.content to {{ services.db.creds.password }} and list TOKEN under services.app.secrets, then read /run/secrets/TOKEN instead.",
  );
});

test("advice for an expression at a field with no alternative names no literal reference syntax", () => {
  const { suggestion } = unsupportedSecretReference({
    path: ["services", "app", "image"],
    references: ["TOKEN"],
    value: "",
    expression: "{{ services.db.url }}",
  });
  expect(suggestion).toStartWith("Use a secret, or an expression that reads one, only in ");
  expect(suggestion).not.toContain("${secret:");
});

test.each([
  [["configs", "demo", "content"]],
  [["services", "app", "mounts", 0, "content"]],
  [["variants", 0, "config", "services", "app", "mounts", 0, "content"]],
])("a secret in inline file text at %j points at a file secret", (path) => {
  const input = { path, value: "${secret:TOKEN}", references: ["TOKEN"] };
  const { suggestion } = unsupportedSecretReference(input);
  expect(suggestion).toContain("secrets.<name>.content");
  expect(suggestion).toContain("$${secret:...}");
  // An expression has no literal form to fall back to.
  const expression = unsupportedSecretReference({ ...input, expression: "{{ services.db.creds.password }}" });
  expect(expression.suggestion).toContain("secrets.<name>.content");
  expect(expression.suggestion).not.toContain("${secret:");
});
