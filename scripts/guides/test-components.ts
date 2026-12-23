import { CAPTURE_ARG } from "../../core/src/docs/guide-compiler/capture-token.ts";
import type { VariableProps } from "../../sdk/src/docs/components/index.ts";
import type { GuideStepComponent, GuideStepNode } from "./model.ts";

const quote = (value: string): string => JSON.stringify(value);
export const sourceComment = (sourcePath: string, line: number): string =>
  `  // @source: ${sourcePath}:${line}`;
export const renderVariableSetup = (variables: ReadonlyMap<string, VariableProps>): string =>
  [...variables.values()]
    .map((variable) => {
      const display =
        variable.display === undefined ? "" : `\n    // @display: ${variable.name} = ${variable.display}`;
      return `${display}\n    context.vars.set(${quote(variable.name)}, { value: ${quote(variable.value)}${variable.display === undefined ? "" : `, display: ${quote(variable.display)}`} });`;
    })
    .join("\n");

export const renderCleanupFinalizer = (step: GuideStepNode, sourcePath: string, index: number): string => {
  const marker = step.components.find((component) => component.kind === "Cleanup");
  if (marker === undefined) return "";
  const actions = step.components
    .map((component) => renderStepComponent(component, sourcePath, true))
    .filter(Boolean)
    .map((action) => `Effect.gen(function* () {\n${action}\n    })`);
  return `${sourceComment(sourcePath, marker.line)}\n    const cleanup${index} = yield* context.deferCleanup([${actions.join(",\n")}], ${step.hidden});`;
};

const renderRun = (
  component: Extract<GuideStepComponent, { kind: "Run" }>,
  sourcePath: string,
  command: string,
): string => {
  const props = component.props;
  if ("runtime" in props)
    return [
      sourceComment(sourcePath, component.line),
      "    {",
      "      void LandoCore;",
      "      void LandoTesting;",
      props.code
        .split("\n")
        .map((line) => `      ${line}`)
        .join("\n"),
      "    }",
    ].join("\n");
  if ("command" in props)
    return [
      `    lastRun = yield* context.runCli(${command}, {`,
      `      answers: ${JSON.stringify(props.answers ?? {})},`,
      ...(props.enter === undefined ? [] : [`      enter: ${quote(props.enter)},`]),
      ...(props.env === undefined ? [] : [`      env: ${JSON.stringify(props.env)},`]),
      "    });",
      "    lastEvents = lastRun.events;",
      `    expect(lastRun.exitCode, \`stdout:\\n\${lastRun.stdout}\\nstderr:\\n\${lastRun.stderr}\`).toBe(${props.expectExit ?? 0});`,
      ...(props.capture === undefined
        ? []
        : [`    yield* context.capture.record(${JSON.stringify(props.capture)}, lastRun.stdout);`]),
    ].join("\n");
  return `    yield* context.shell(${quote(props.shell)});`;
};
const renderVerify = (
  component: Extract<GuideStepComponent, { kind: "Verify" }>,
  command: string,
): string => {
  const props = component.props;
  const expected = props.expect === undefined ? undefined : JSON.stringify(props.expect, null, 2);
  if (props.event !== undefined)
    return [
      `    const tagged = lastEvents.filter((event) => event._tag === ${quote(props.event)});`,
      `    const actual = ${expected === undefined ? "tagged.at(-1)" : `tagged.findLast((event) => matchesExpected(event, ${expected})) ?? tagged.at(-1)`};`,
      `    const matched = ${expected === undefined ? "actual !== undefined" : `actual !== undefined && matchesExpected(actual, ${expected})`};`,
      `    yield* context.transcript.append({ kind: "verify", target: "event", matched, expected: ${expected ?? quote(props.event)}, actual });`,
      `    expect(matched, ${quote(`last ${props.event} event: `)} + JSON.stringify(actual ?? null)).toBe(true);`,
    ].join("\n");
  if (props.command !== undefined)
    return [
      `    const verifyRun = yield* context.runCli(${command}${props.env === undefined ? "" : `, { env: ${JSON.stringify(props.env)} }`});`,
      "    lastEvents = verifyRun.events;",
      `    expect(verifyRun.exitCode, \`stdout:\\n\${verifyRun.stdout}\\nstderr:\\n\${verifyRun.stderr}\`).toBe(${props.expectExit ?? 0});`,
      ...(expected === undefined
        ? []
        : [
            `    expect(matchesExpected({ stdout: verifyRun.stdout, stderr: verifyRun.stderr }, ${expected}), \`stdout:\\n\${verifyRun.stdout}\\nstderr:\\n\${verifyRun.stderr}\`).toBe(true);`,
          ]),
    ].join("\n");
  if (props.file !== undefined)
    return [
      `    const fileContent = yield* Effect.promise(() => Bun.file(join(context.testDir, ${quote(props.file)})).text());`,
      `    const matched = ${expected === undefined ? "fileContent !== undefined" : `matchesExpected(fileContent, ${expected})`};`,
      `    yield* context.transcript.append({ kind: "verify", target: "file", matched, expected: ${expected ?? quote(props.file)}, actual: fileContent });`,
      `    expect(matched, ${quote(`${props.file}:\n`)} + fileContent).toBe(true);`,
    ].join("\n");
  return [
    '    const failureText = lastRun === undefined ? "" : `${lastRun.stdout}\\n${lastRun.stderr}`;',
    "    const actual = errorTagFromRun(lastRun);",
    `    const matched = actual === ${quote(props.errorTag ?? "")}${expected === undefined ? "" : ` && matchesExpected(failureText, ${expected})`};`,
    `    yield* context.transcript.append({ kind: "verify", target: "errorTag", matched, expected: ${quote(props.errorTag ?? "")}, actual });`,
    "    expect(matched, `error tag: ${actual}\\n${failureText}`).toBe(true);",
  ].join("\n");
};
export const renderStepComponent = (
  component: GuideStepComponent,
  sourcePath: string,
  cleanup = false,
): string => {
  if (component.kind === "Variable" || component.kind === "Cleanup") return "";
  const argv = component.kind === "Run" || component.kind === "Verify" ? component.argv : undefined;
  if (
    (component.kind === "Run" || component.kind === "Verify") &&
    "command" in component.props &&
    component.props.command !== undefined &&
    argv === undefined
  )
    throw new Error(`Unresolved guide command at line ${component.line}`);
  const usesCapture = argv?.some((word) => CAPTURE_ARG.test(word)) === true;
  const command = usesCapture ? "argv" : JSON.stringify(argv ?? []);
  if (component.kind === "Run" && "runtime" in component.props)
    return renderRun(component, sourcePath, command);
  const body = (() => {
    switch (component.kind) {
      case "Run":
        return renderRun(component, sourcePath, command);
      case "Verify":
        return renderVerify(component, command);
      case "Fetch": {
        const { expect, ...request } = component.props;
        const status = typeof expect.status === "number" ? [expect.status] : expect.status;
        return [
          `    const response = yield* context.fetch(${JSON.stringify(request)});`,
          `    expect(${JSON.stringify(status)}, "Fetch returned HTTP " + response.status).toContain(response.status);`,
          ...Object.entries(expect.headers ?? {}).map(
            ([name, matcher]) =>
              `    expect(matchesExpected(response.headers[${quote(name.toLowerCase())}] ?? null, ${JSON.stringify(matcher)}), ${quote(`Fetch response header ${name}: `)} + JSON.stringify(response.headers[${quote(name.toLowerCase())}] ?? null)).toBe(true);`,
          ),
          ...(expect.body === undefined
            ? []
            : [
                `    expect(matchesExpected(response.body, ${JSON.stringify(expect.body)}), "Fetch response body: " + JSON.stringify(response.body)).toBe(true);`,
              ]),
        ].join("\n");
      }
      case "UseFixture":
        return `    yield* context.fixtures.use(${quote(component.props.name)});`;
      case "Inline":
        return `    yield* context.transcript.append({ kind: "inline", lang: ${quote(component.props.lang)}, code: ${quote(component.props.code)} });`;
      case "Inspect": {
        const props = component.props;
        const arg =
          props.file !== undefined
            ? `{ file: ${quote(props.file)} }`
            : props.json !== undefined
              ? `{ json: ${quote(props.json)} }`
              : props.events === true
                ? "{ events: true }"
                : "{ output: true }";
        return `    yield* context.inspect(${arg});`;
      }
    }
  })();
  const setup = usesCapture
    ? `    const argv = yield* context.capture.argv(${JSON.stringify(argv)}, ${cleanup});\n    if (argv === undefined) return;\n`
    : "";
  return `${sourceComment(sourcePath, component.line)}\n    {\n${setup}${body}\n    }`;
};
