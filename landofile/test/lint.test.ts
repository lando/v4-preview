import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LandofileFormConflictError } from "@lando/sdk/errors";
import {
  composeServiceDispositions,
  composeTagDispositions,
  composeTopLevelDispositions,
} from "@lando/sdk/landofile";
import { formatValidationIssuePath } from "@lando/sdk/schema";
import { Cause, Effect, Exit, Layer } from "effect";
import { lintLandofile } from "../src/lint.ts";
import { loadLandofileFile } from "../src/service.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";
import { approvedTypeScriptFixture } from "./typescript-approval-fixture.ts";

describe("lintLandofile", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lando-lint-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const lint = (cwd: string, approved = false) =>
    Effect.runPromiseExit(
      lintLandofile(
        { cwd },
        {
          ports: makeTestLandofilePorts(cwd),
          stateStore: makeTestLandofileStateStore(),
          templates: { modules: [] },
        },
      ).pipe(Effect.provide(approved ? approvedTypeScriptFixture(cwd) : Layer.empty)),
    );

  const write = async (content: string) => writeFile(join(dir, ".lando.yml"), content, "utf8");

  test("preserves the closest-key suggestion when an unknown key contains a planner expression", async () => {
    // Given
    await write('name: typo\nservices:\n  web:\n    imgae: "{{ app.name }}"\n');
    // When
    const result = await Effect.runPromise(lintLandofile({ cwd: dir }));
    // Then
    expect(result.valid).toBe(false);
    expect(result.violations).toContainEqual(
      expect.objectContaining({
        path: ["services", "web", "imgae"],
        suggestion: 'Did you mean "image"?',
      }),
    );
  });

  test("retains route shorthand for resolved planner validation", async () => {
    // Given
    await write(
      'name: routes\nservices:\n  web:\n    routes:\n      - "http://app.lndo.site"\n  api:\n    routes:\n      - "api.lndo.site"\n      - "api:65536"\n',
    );
    // When
    const result = await Effect.runPromise(lintLandofile({ cwd: dir }));
    // Then
    expect(result.valid).toBe(true);
    expect(result.violations).toEqual([]);
  });

  test("accepts filters on object routes", async () => {
    // Given
    await write(
      "name: routes\nservices:\n  web:\n    routes:\n      - hostname: app.lndo.site\n        filters:\n          - kind: requestHeader\n            name: identity\n            header: X-Test\n            value: yes\n  api:\n    routes:\n      - hostname: api.lndo.site\n        filters:\n          - kind: stripPrefix\n            prefix: /api\n",
    );
    // When
    const result = await Effect.runPromise(lintLandofile({ cwd: dir }));
    // Then
    expect(result.valid).toBe(true);
    expect(result.violations).toEqual([]);
  });

  test("a valid Landofile lints clean", async () => {
    await write("name: myapp\nrecipe: lamp\n");
    const exit = await lint(dir);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.valid).toBe(true);
      expect(exit.value.violations).toHaveLength(0);
      expect(exit.value.app).toBe("myapp");
      expect(exit.value.file.endsWith(".lando.yml")).toBe(true);
    }
  });

  test("YAML anchors and merge keys lint through their resolved values", async () => {
    await write(
      [
        "name: anchored-app",
        "x-service-defaults: &service-defaults",
        "  type: node:22",
        "services:",
        "  web:",
        "    <<: *service-defaults",
      ].join("\n"),
    );

    const exit = await lint(dir);

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.valid).toBe(true);
      expect(exit.value.violations).toHaveLength(0);
    }
  });

  test("an unknown alias stays a parser violation instead of a Compose rejection", async () => {
    await write("name: alias-error\nservices:\n  web: *missing\n");

    const exit = await lint(dir);

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.valid).toBe(false);
      expect(exit.value.violations).toEqual([
        expect.objectContaining({ path: [], message: expect.stringMatching(/Unknown YAML alias/) }),
      ]);
      expect(
        exit.value.violations.some((entry) =>
          Object.values(composeTagDispositions).some(
            (disposition) => entry.suggestion === disposition.remediation,
          ),
        ),
      ).toBe(false);
    }
  });

  test("a TS-only Landofile lints clean", async () => {
    await writeFile(
      join(dir, ".lando.ts"),
      'export default { name: "ts-app", services: { web: { image: "node:lts" } } };\n',
      "utf8",
    );

    const exit = await lint(dir, true);

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.valid).toBe(true);
      expect(exit.value.app).toBe("ts-app");
      expect(exit.value.violations).toHaveLength(0);
    }
  });

  test("mixed YAML and TS layers merge before linting", async () => {
    await writeFile(join(dir, ".lando.base.yml"), "name: mixed-app\nrecipe: lamp\n", "utf8");
    await writeFile(
      join(dir, ".lando.ts"),
      'export default { services: { web: { image: "node:lts" } } };\n',
      "utf8",
    );

    const exit = await lint(dir, true);

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.valid).toBe(true);
      expect(exit.value.app).toBe("mixed-app");
      expect(exit.value.violations).toHaveLength(0);
    }
  });

  test("lint stays invalid when a canonical value masks an invalid lower-layer value", async () => {
    await writeFile(join(dir, ".lando.base.yml"), "name: layered-app\nrecipe: true\n", "utf8");
    await write("recipe: lamp\n");

    const exit = await lint(dir);

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.valid).toBe(false);
      expect(exit.value.app).toBe("layered-app");
      expect(
        exit.value.violations.some((violation) => formatValidationIssuePath(violation.path) === "recipe"),
      ).toBe(true);
    }
  });

  test("accepts whole-value typed expressions before schema validation", async () => {
    // Given
    await write(
      "name: typed\nservices:\n  web:\n    init: \"{{ eq(default(env.LANDO_TYPED_FLAG, 'off'), 'on') }}\"\n",
    );
    // When
    const exit = await lint(dir);
    // Then
    expect(Exit.isSuccess(exit) && exit.value.valid).toBe(true);
  });

  test("reports an unset env expression at its path in the authoring layer", async () => {
    // Given
    await write("name: typed\n");
    await writeFile(
      join(dir, ".lando.base.yml"),
      'services:\n  web:\n    init: "{{ env.LANDO_TYPED_UNSET_FOR_LINT }}"\n',
    );
    // When
    const result = await Effect.runPromise(lintLandofile({ cwd: dir }));
    // Then
    expect(result).toMatchObject({
      valid: false,
      file: join(dir, ".lando.base.yml"),
      violations: [{ path: ["services", "web", "init"] }],
    });
  });

  test("same-layer YAML and TS forms fail with LandofileFormConflictError", async () => {
    await writeFile(join(dir, ".lando.yml"), "name: yaml-app\n", "utf8");
    await writeFile(join(dir, ".lando.ts"), 'export default { name: "ts-app" };\n', "utf8");

    const exit = await lint(dir);

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(LandofileFormConflictError);
      }
    }
  });

  test("an unknown top-level key is reported as a structured violation (schema-only, no scanner error)", async () => {
    await write("name: myapp\nbogusKey: nope\n");
    const exit = await lint(dir);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.valid).toBe(false);
      expect(exit.value.violations.length).toBeGreaterThan(0);
      const v = exit.value.violations[0];
      expect(Array.isArray(v?.path)).toBe(true);
      expect(typeof v?.message).toBe("string");
      expect(formatValidationIssuePath(v?.path ?? [])).toContain("bogusKey");
      expect(v?.suggestion).toBeDefined();
    }
  });

  test("top-level Compose subset keys lint clean while version is accepted as deprecated", async () => {
    await writeFile(join(dir, "compose.yml"), "services:\n  worker:\n    image: busybox\n");
    await write(
      [
        "name: myapp",
        'version: "3.9"',
        "services:",
        "  web:",
        "    image: node:20",
        "volumes:",
        "  data: {}",
        "networks:",
        "  frontend: {}",
        "configs:",
        "  app_config:",
        "    file: ./config.json",
        "secrets:",
        "  db_password:",
        "    file: ./.secrets/db-password",
        "includes:",
        "  - source: ./compose.yml",
        "    kind: compose",
        "x-team:",
        "  owner: platform",
        "",
      ].join("\n"),
    );
    const exit = await lint(dir);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.valid).toBe(true);
      expect(exit.value.violations).toHaveLength(0);
    }
  });

  test("misplaced top-level keys get factual remediation", async () => {
    await write("name: myapp\nprofiles: [dev]\nextensions: {}\n");
    const exit = await lint(dir);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.valid).toBe(false);
      const profilesViolation = exit.value.violations.find(
        (entry) => formatValidationIssuePath(entry.path) === "profiles",
      );
      expect(profilesViolation?.suggestion).not.toContain("Unsupported Compose top-level key");
      expect(profilesViolation?.suggestion).toContain("service-level key");
      const extensionsViolation = exit.value.violations.find(
        (entry) => formatValidationIssuePath(entry.path) === "extensions",
      );
      expect(extensionsViolation?.suggestion).not.toContain("Unsupported Compose top-level key");
      expect(extensionsViolation?.suggestion).toContain("not a Compose key");
      expect(extensionsViolation?.suggestion).toContain("x-*");
      expect(extensionsViolation?.suggestion).toContain("providers.<provider-id>");
    }
  });

  test("a rejected Compose top-level key uses the matrix remediation", async () => {
    // Given
    await write("name: myapp\nmodels:\n  assistant: {}\n");

    // When
    const exit = await lint(dir);

    // Then
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      const violation = exit.value.violations.find(
        (entry) => formatValidationIssuePath(entry.path) === "models",
      );
      expect(violation?.suggestion).toBe(composeTopLevelDispositions.models?.remediation);
    }
  });

  test("a nested unknown key under an accepted top-level key keeps precise remediation", async () => {
    await write("name: myapp\nservices:\n  web:\n    image: node:20\n    bogus_nested: 1\n");
    const exit = await lint(dir);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.valid).toBe(false);
      const violation = exit.value.violations.find(
        (entry) => formatValidationIssuePath(entry.path) === "services.web.bogus_nested",
      );
      expect(violation?.suggestion).toBe(
        'Remove the unknown key "bogus_nested"; it is not part of the canonical Landofile schema.',
      );
      const parentViolation = exit.value.violations.find(
        (entry) => formatValidationIssuePath(entry.path) === "services",
      );
      expect(parentViolation?.suggestion).toBeUndefined();
    }
  });

  test("a rejected Compose service key uses the matrix remediation", async () => {
    await write("name: myapp\nservices:\n  web:\n    deploy:\n      replicas: 3\n");

    const exit = await lint(dir);

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      const violation = exit.value.violations.find(
        (entry) => formatValidationIssuePath(entry.path) === "services.web.deploy.replicas",
      );
      expect(violation?.suggestion).toBe(composeServiceDispositions["deploy.replicas"]?.remediation);
    }
  });

  test("a native reset tag is valid", async () => {
    await write("name: myapp\nservices:\n  web:\n    image: !reset node:20\n");

    const exit = await lint(dir);

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value).toMatchObject({ valid: true, violations: [] });
    }
  });

  test.each([
    ["an identity field", "    routes:\n      - hostname: !override web.test\n"],
    ["an unknown key", "    environmnt: !reset\n"],
  ])("lint and load agree that a directive on %s is invalid", async (_label, member) => {
    // Given a directive that cannot survive layer decoding.
    await write(`name: myapp\nservices:\n  web:\n${member}`);

    // When linted and loaded.
    const result = await Effect.runPromise(lintLandofile({ cwd: dir }));
    const loaded = await Effect.runPromiseExit(loadLandofileFile(join(dir, ".lando.yml")));

    // Then both reject it, and lint names the containing-value remediation.
    expect(result.valid).toBe(false);
    expect(result.violations.map(({ suggestion }) => suggestion).join(" ")).toContain("containing");
    expect(Exit.isFailure(loaded)).toBe(true);
    if (Exit.isFailure(loaded)) {
      const error = Cause.findErrorOption(loaded.cause);
      expect(error._tag === "Some" ? error.value._tag : undefined).toBe("LandofileValidationError");
    }
  });

  test("an anchored native reset tag is valid", async () => {
    await write("name: myapp\nservices:\n  web:\n    image: &shared !reset node:20\n");

    const exit = await lint(dir);

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value).toMatchObject({ valid: true, violations: [] });
    }
  });

  test("a rejected key suppresses its schema cascade without hiding ordinary violations", async () => {
    const rejectedPath = "services.web.deploy.replicas";
    await write("name: myapp\nservices:\n  web:\n    deploy:\n      replicas: 3\n    bogus_nested: true\n");

    const exit = await lint(dir);

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(
        exit.value.violations.some((entry) => formatValidationIssuePath(entry.path) === rejectedPath),
      ).toBe(true);
      expect(
        exit.value.violations.some(
          (entry) => formatValidationIssuePath(entry.path) === "services.web.bogus_nested",
        ),
      ).toBe(true);
      expect(
        exit.value.violations.filter((entry) =>
          formatValidationIssuePath(entry.path).startsWith(rejectedPath),
        ),
      ).toHaveLength(1);
    }
  });

  test("a preserved Compose deploy resources key is not rejected", async () => {
    await write(
      'name: myapp\nservices:\n  web:\n    deploy:\n      resources:\n        limits:\n          cpus: "0.5"\n',
    );

    const exit = await lint(dir);

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.violations.some((entry) => entry.message.includes("rejected Compose key"))).toBe(
        false,
      );
    }
  });

  test("a wrong-typed value is reported as a violation with a path", async () => {
    await write("name: myapp\nruntime: 3\n");
    const exit = await lint(dir);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.valid).toBe(false);
      expect(exit.value.violations.some((v) => v.path.includes("runtime"))).toBe(true);
    }
  });

  test("sshAgent.mode host lints clean", async () => {
    await write("name: myapp\nsshAgent:\n  mode: host\n");
    const exit = await lint(dir);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.valid).toBe(true);
      expect(exit.value.violations).toEqual([]);
    }
  });

  test("sshAgent.socket must be a string", async () => {
    await write("name: myapp\nsshAgent:\n  socket: 123\n");
    const exit = await lint(dir);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.valid).toBe(false);
      const violation = exit.value.violations.find(
        (entry) => formatValidationIssuePath(entry.path) === "sshAgent.socket",
      );
      expect(violation?.message).toMatch(/Expected .*string/);
      expect(violation?.suggestion).toContain("sshAgent.socket");
      expect(violation?.suggestion).toContain("string");
    }
  });

  test.each([
    [
      "a listed step",
      "      app:\n        - run: composer install\n          sources:\n            - git: /srv/tool.git\n              path: /opt/tool\n",
      "services.app.build.app[0].sources",
    ],
    [
      "a single step",
      "      app:\n        run: composer install\n        sources:\n          - git: /srv/tool.git\n            path: /opt/tool\n",
      "services.app.build.app.sources",
    ],
    [
      "a prepare step",
      "      prepare:\n        - run: make\n          sources:\n            - git: /srv/tool.git\n              path: /opt/tool\n",
      "services.app.build.prepare[0].sources",
    ],
  ])("sources on %s of build.app or build.prepare points at build.artifact", async (_case, build, path) => {
    await write(`name: myapp\nservices:\n  app:\n    build:\n${build}`);
    const exit = await lint(dir);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.valid).toBe(false);
      const violation = exit.value.violations.find((entry) => formatValidationIssuePath(entry.path) === path);
      expect(violation?.suggestion).toContain("build.artifact");
    }
  });

  test.each([
    ["https://deploy:s3cr3t-canary@github.com/acme/tool.git", "credential helper"],
    ["https://s3cr3t-canary@github.com/acme/tool.git", "credential helper"],
    ["../s3cr3t-canary/tool.git", "absolute path"],
  ])("a git source %s fails lint without echoing it", async (git, suggestion) => {
    await write(
      `name: myapp\nservices:\n  app:\n    image: alpine:3\n    build:\n      artifact:\n        - run: make\n          sources:\n            - git: ${git}\n              path: /opt/tool\n`,
    );
    const exit = await lint(dir);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.valid).toBe(false);
      const violation = exit.value.violations.find(
        (entry) => formatValidationIssuePath(entry.path) === "services.app.build.artifact[0].sources[0].git",
      );
      expect(violation?.suggestion).toContain(suggestion);
      expect(JSON.stringify(exit.value)).not.toContain("s3cr3t-canary");
    }
  });

  test("a malformed YAML file folds into a violation (valid:false), not a hard crash", async () => {
    await write(":\n  - broken\n::::\n");
    const exit = await lint(dir);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.valid).toBe(false);
      expect(exit.value.violations.length).toBeGreaterThan(0);
    }
  });

  test("a template render error preserves template-source line and column", async () => {
    await write("template: definitely-missing\nname: myapp\n");
    const exit = await lint(dir);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.valid).toBe(false);
      const violation = exit.value.violations[0];
      expect(formatValidationIssuePath(violation?.path ?? [])).toBe("");
      expect(violation?.line).toBe(1);
      expect(violation?.column).toBe(1);
    }
  });

  test("a missing Landofile fails with LandofileNotFoundError", async () => {
    const exit = await lint(dir);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = exit.cause;
      expect(JSON.stringify(failure)).toContain("LandofileNotFoundError");
    }
  });
});
