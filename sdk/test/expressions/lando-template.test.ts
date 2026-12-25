import { describe, expect, test } from "bun:test";
import { parseExpressionEither } from "@lando/sdk/expressions";
import { landoTemplateEngine } from "@lando/sdk/template";
import { Effect } from "effect";

const run = (source: string, vars: Record<string, unknown> = {}, scope = "recipe") => {
  const compiled = Effect.runSync(landoTemplateEngine.compile({ id: "fixture.tmpl", source }));
  return Effect.runSync(
    landoTemplateEngine.render(compiled, {
      bootstrapLevel: "app",
      env: { HOME: "host-secret" },
      vars,
      scope,
    }),
  );
};
describe("lando whole-file engine", () => {
  test("interprets nested blocks and lexical aliases without generated JavaScript", () => {
    expect(
      run(
        "{{ for value, i in answers.items }}{{ if value.enabled }}{{ i }}={{ value.name }};{{ else }}skip;{{ end }}{{ end }}",
        {
          answers: {
            items: [
              { name: "a", enabled: true },
              { name: "b", enabled: false },
            ],
          },
        },
      ),
    ).toBe("0=a;skip;");
  });
  test("renders literal shell syntax and escapes", () => {
    expect(run('A $NAME ${NAME} $${literal} {{{{ end }} {{# comment #}} {{ "a}}b" }}')).toBe(
      "A $NAME ${NAME} $${literal} {{ end }}  a}}b",
    );
  });
  test("renders plain text with value-tag trim and literal produced delimiters", () => {
    const source = [
      'Services: {{ for name, index in ["web", "worker"] }}{{ if index }}, {{ end }}{{ name }}{{ end }}',
      'Trim: left   {{- " / " -}}   right',
      "Literal: $NAME ${NAME} $${NAME} {{{{ name }}",
      'Produced: {{ "{{ another expression }}" }}',
      "{{# This comment is removed. #}}",
      "",
    ].join("\n");
    expect(run(source)).toBe(
      [
        "Services: web, worker",
        "Trim: left / right",
        "Literal: $NAME ${NAME} $${NAME} {{ name }}",
        "Produced: {{ another expression }}",
        "",
        "",
      ].join("\n"),
    );
  });
  test.each(["recipe", "landofile"])("still renders a Lando tag after a dollar in %s templates", (scope) => {
    expect(run("${{ answers.name }}", { answers: { name: "demo" } }, scope)).toBe("$demo");
  });
  test("trims whitespace at block tags and avoids evaluating inactive branches", () => {
    expect(
      run("a   {{- if answers.yes -}}  {{ answers.missing }} {{ else -}} b {{- end -}} c", {
        answers: { yes: false },
      }),
    ).toBe("abc");
  });
  test("renders object keys in insertion order and supports shadowing", () => {
    expect(
      run("{{ for value, key in answers.items }}{{ key }}={{ value }};{{ end }}", {
        answers: { items: { a: 1, b: 2 } },
      }),
    ).toBe("a=1;b=2;");
  });
  test.each(["true", "false", "null", "path", "end"])("rejects reserved loop variable %s", (name) => {
    const failure = Effect.runSync(
      Effect.flip(
        landoTemplateEngine.compile({ id: "f", source: `line\n{{ for ${name} in [1] }}{{ end }}` }),
      ),
    );
    expect(failure.message).toContain(`"${name}" cannot be used as a loop variable`);
    expect([failure.line, failure.column]).toEqual([2, 1]);
  });
  test("missing values and host environment fail for auxiliary files", () => {
    expect(() => run("{{ env.HOME }}")).toThrow();
    expect(() => run("{{ answers.missing }}", { answers: {} })).toThrow();
    expect(run("{{ env.HOME }}", {}, "landofile")).toBe("host-secret");
  });
  test("reads only the selected recorded environment member", () => {
    const reads: string[] = [];
    const env = new Proxy(
      { HOME: "shown", OTHER: "private" },
      {
        ownKeys() {
          throw new Error("environment must not be enumerated");
        },
        get(target, key) {
          if (typeof key === "string") reads.push(key);
          return Reflect.get(target, key);
        },
      },
    );
    const compiled = Effect.runSync(landoTemplateEngine.compile({ id: "f", source: "{{ env.HOME }}" }));
    expect(
      Effect.runSync(
        landoTemplateEngine.render(compiled, { bootstrapLevel: "app", env, scope: "landofile" }),
      ),
    ).toBe("shown");
    expect(reads).toEqual(["HOME"]);
  });
  test("env projection refuses forged secret descriptors", () => {
    const compiled = Effect.runSync(landoTemplateEngine.compile({ id: "f", source: "{{ env.HOME }}" }));
    const env = { HOME: { _tag: "SecretRef", reference: "secret" } } as unknown as Record<string, string>;
    expect(() =>
      Effect.runSync(
        landoTemplateEngine.render(compiled, { bootstrapLevel: "app", env, scope: "landofile" }),
      ),
    ).toThrow();
  });
  test("syntax and render errors carry the expression location", () => {
    const compileError = Effect.runSync(
      Effect.flip(landoTemplateEngine.compile({ id: "f", source: "line\n{{ if true + }}" })),
    );
    expect(compileError.line).toBe(2);
    expect(compileError.column).toBeGreaterThan(3);
    const compiled = Effect.runSync(
      landoTemplateEngine.compile({ id: "f", source: "one\ntwo {{ answers.absent }}" }),
    );
    const renderError = Effect.runSync(
      Effect.flip(
        landoTemplateEngine.render(compiled, {
          bootstrapLevel: "app",
          env: {},
          scope: "recipe",
          vars: { answers: {} },
        }),
      ),
    );
    expect([renderError.line, renderError.column]).toEqual([2, 8]);
  });
  test("nested dormant branches never evaluate missing paths", () => {
    expect(
      run("{{ if false }}{{ if answers.nope }}bad{{ end }}{{ else if true }}ok{{ else }}bad{{ end }}"),
    ).toBe("ok");
  });
  test("whole-file structured literals, quotes and trim boundaries", () => {
    expect(run('{{ for v, k in {a: "}}", b: "x"} }}{{ k }}:{{ v }};{{ end }}')).toBe("a:}};b:x;");
    expect(run("x  {{- if false -}} no {{- else -}} yes {{- end -}}  y")).toBe("xyesy");
    expect(run("{{ if true }}a{{ if true }}b  {{ end }}{{- end }}z")).toBe("abz");
  });
  test("reports source location and bounds output", () => {
    const compiled = Effect.runSync(
      landoTemplateEngine.compile({ id: "f", source: "one\ntwo {{ answers.absent }}" }),
    );
    const failure = Effect.runSyncExit(
      landoTemplateEngine.render(compiled, {
        bootstrapLevel: "app",
        env: {},
        scope: "recipe",
        vars: { answers: {} },
      }),
    );
    expect(failure._tag).toBe("Failure");
    expect(() => run("{{ answers.text }}", { answers: { text: "x".repeat(4 * 1024 * 1024 + 1) } })).toThrow();
  });
  test("shares the expression work limit across one render, not across renders", () => {
    const compiled = Effect.runSync(
      landoTemplateEngine.compile({
        id: "repeated.tmpl",
        source: "{{ for i in range(0, answers.count) }}{{ length(range(0, 1000)) }};{{ end }}",
      }),
    );
    const render = (count: number) =>
      landoTemplateEngine.render(compiled, {
        bootstrapLevel: "app",
        scope: "recipe",
        env: {},
        vars: { answers: { count } },
      });
    const exhausted = Effect.runSync(Effect.flip(render(110)));
    expect(exhausted.message).toContain("Expression budget exceeded (maxSteps)");
    expect(Effect.runSync(render(2))).toBe("1000;1000;");
  });
  test("reports malformed block and rejects value-site end tag", () => {
    expect(() => run("{{ if true }}missing")).toThrow();
    expect(() => run("{{ else }}")).toThrow();
    for (const reserved of ["end", "in"]) {
      expect(parseExpressionEither(`{{ ${reserved} }}`, { filePath: "x" })._tag).toBe("Failure");
    }
    expect(() => run("{{ in }}", { in: "value" })).toThrow();
    expect(run("{{ vars.in }}", { in: "value" })).toBe("value");
  });
});
