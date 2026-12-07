import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { unitShardCommands } from "../../../scripts/test-shards.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const runbookPath = resolve(repoRoot, "docs/contributing/ci.md");
const readmePath = resolve(repoRoot, "README.md");
const repositoryPath = resolve(repoRoot, "docs/contributing/repository.md");
const betaDecisionsPath = resolve(repoRoot, "docs/contributing/decisions.md");
const rootPackagePath = resolve(repoRoot, "package.json");
const corePackagePath = resolve(repoRoot, "core/package.json");
const bunVersionPath = resolve(repoRoot, ".bun-version");
const githubPath = resolve(repoRoot, ".github");
const ciWorkflowPath = resolve(githubPath, "workflows/ci.yml");

const readText = async (path: string): Promise<string> => Bun.file(path).text();

const listPrTemplates = async (): Promise<ReadonlyArray<string>> => {
  const rootEntries = await readdir(githubPath, { withFileTypes: true });
  const templates = rootEntries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().includes("pull_request_template"))
    .map((entry) => resolve(githubPath, entry.name));
  const templateDir = rootEntries.find(
    (entry) => entry.isDirectory() && entry.name === "PULL_REQUEST_TEMPLATE",
  );

  if (templateDir === undefined) return templates;

  const templateEntries = await readdir(resolve(githubPath, templateDir.name), { withFileTypes: true });
  return [
    ...templates,
    ...templateEntries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => resolve(githubPath, templateDir.name, entry.name)),
  ];
};

describe("ci runbook", () => {
  test("documents clean-checkout codegen before typecheck", async () => {
    // Given: the authoritative CI runbook's clean-checkout prerequisites and typecheck step.
    const runbook = await readText(runbookPath);

    // When: install and codegen prerequisites are compared with the typecheck command.
    const installIndex = runbook.indexOf("`bun install`");
    const codegenIndex = runbook.indexOf("`bun run codegen`");
    const typecheckIndex = runbook.indexOf("\nbun run typecheck\n");

    // Then: generated sources are materialized after install and before typecheck.
    expect(installIndex).toBeGreaterThanOrEqual(0);
    expect(codegenIndex).toBeGreaterThan(installIndex);
    expect(typecheckIndex).toBeGreaterThan(codegenIndex);
  });

  test("documents local commands and failure artifacts", async () => {
    const runbook = await readText(runbookPath);

    expect(runbook).toContain("bun run codegen:check");
    expect(runbook).toContain("bun run typecheck");
    expect(runbook).toContain("bun run lint");
    expect(runbook).toContain("bun run check:boundaries");
    expect(runbook).toContain("bun run check:runtime-bundle-manifest");
    expect(runbook).toContain("bun run scripts/check-boundaries.ts <rule-id>");
    expect(runbook).toContain("scripts/boundary/rules/");
    expect(runbook).toContain("bun run test:unit");
    expect(unitShardCommands()).toEqual(runbook.match(/^bun run test:unit:shard \d+\/\d+$/gm) ?? []);
    expect(runbook).toContain("`--parallel --no-isolate` was tried on the shard runtime and rejected");
    expect(runbook).toContain("bun run scripts/update-test-timings.ts");
    expect(runbook).toContain("Every platform cell runs the fork-safe portable static gates");
    expect(runbook).toContain("`unit-tests-linux-x64-shard`");
    expect(runbook).toContain("nightly-tier-unit-tests-linux-x64");
    expect(runbook).toContain("static-checks-scope");
    expect(runbook).toContain("unit-tests-linux-x64");
    expect(runbook).toContain("darwin-arm64");
    expect(runbook).toContain("build-windows-x64");
    expect(runbook).toContain("bun run build");
    expect(runbook).toContain("CI pins Bun via `.bun-version`");
    expect(runbook).toContain("Provider integration tests intentionally stay serial");
    expect(runbook).toContain("::notice title=ci-timing::");
    expect(runbook).toContain("timeout cap");
    expect(runbook).toContain("BUN_INSTALL_GLOBAL_STORE=1 bun install --linker=isolated");
    expect(runbook).toContain("prepares the default Lando provider through `lando setup`");
    expect(runbook).toContain("scripts/build-runtime-bundle.ts --local");
    expect(runbook).toContain("LANDO_RUNTIME_BUNDLE_MANIFEST");
    expect(runbook).toContain("dist/lando setup --yes --provider=lando");
    expect(runbook).toContain("`LANDO_TEST_PODMAN_SOCKET` rehearsal fallback");
    expect(runbook).toContain(
      "LANDO_TEST_PODMAN_SOCKET=/tmp/podman.sock bun run test:selection nightly-provider-e2e",
    );
    expect(runbook).toContain("podman system service --time=0 unix:///tmp/podman.sock");
    expect(runbook).toContain("Actions > ci > build-linux-x64 > Artifacts > lando-linux-x64");
    expect(runbook).toContain("bun install --frozen-lockfile --os=* --cpu=*");
    expect(runbook).toContain("bun run codegen:opentui-native-stubs");
    expect(runbook).toContain(
      "bun run scripts/build-compiled-binary.ts --target=bun-${TARGET} --outfile=dist/lando-${TARGET} --minify --sourcemap=external",
    );
    expect(runbook).toContain("LANDO_RELEASE_TARGET=<target>");
    expect(runbook).toContain("LANDO_OPENTUI_ACCEPTANCE_BINARY=<binary>");
    expect(runbook).toContain("bun run bench:opentui-startup -- --binary <binary>");
    expect(runbook).toContain("npm dev package publishing");
    expect(runbook).toContain("npm trusted publishing through GitHub OIDC (`id-token: write`)");
    expect(runbook).toContain("does not use a local `NPM_TOKEN` or `NODE_AUTH_TOKEN` path");
    expect(runbook).toContain("bun run --filter='@lando/sdk' build");
    expect(runbook).toContain("bun run --filter='@lando/container-runtime' build");
    expect(runbook).toContain("bun run --filter='@lando/landofile' build");
    expect(runbook).toContain("bun run --filter='@lando/core' build:manifest");
    expect(runbook).toContain(
      "`@lando/sdk`, `@lando/container-runtime`, `@lando/state-store`, `@lando/landofile`, `@lando/core`",
    );

    const landofileBuildIndex = runbook.indexOf("bun run --filter='@lando/landofile' build");
    const coreTypecheckIndex = runbook.indexOf("bun run --filter='@lando/core' typecheck");
    expect(landofileBuildIndex).toBeGreaterThan(0);
    expect(coreTypecheckIndex).toBeGreaterThan(landofileBuildIndex);
    expect(runbook).toContain("`latest` dist-tag is unchanged");
    expect(runbook).not.toContain("npm install @lando/core@dev");
    expect(runbook).toContain("`provider-integration-diagnostics-linux-x64-<runner>-<suite>`");
    expect(runbook).toContain("## Provider matrix");
    expect(runbook).toContain(
      "runs weekly, on manual dispatch, on pull request when provider-matrix or Docker exec paths change",
    );
    expect(runbook).toContain("automatically after the runtime-bundle publisher");
    expect(runbook).toContain("provider-contracts-docker-latest");
    expect(runbook).toContain("regenerates derived sources before acceptance");
    expect(runbook).toContain(
      "asserts that its feature checks `exec-umask-mode` and `health-start-interval` passed",
    );
    expect(runbook).toContain("release-blocking cells fail the workflow when they fail or skip");
    expect(runbook).toContain("Docker Desktop, Docker Engine, Podman Desktop, Podman, Lima, and OrbStack");
    expect(runbook).toContain("provider-matrix-diagnostics-<cell>");
    expect(runbook).toContain("not listed as a per-PR branch-protection check");
  });

  test("documents schema artifact checks from the generated workflow structure", async () => {
    const [runbook, workflow] = await Promise.all([readText(runbookPath), readText(ciWorkflowPath)]);
    const schemaJob = workflow.match(/^ {2}schema-snapshot:\n[\s\S]*?(?=^ {2}\w)/m)?.[0];
    const schemaSection = runbook.match(
      /^## Generated schema and bundled-codegen gates\n[\s\S]*?(?=^## )/m,
    )?.[0];

    expect(schemaJob).toBeDefined();
    expect(schemaSection).toBeDefined();
    if (schemaJob === undefined || schemaSection === undefined) {
      throw new Error("expected schema job and runbook section");
    }

    const porcelainPaths =
      schemaJob
        .match(/git status --porcelain=v1 --untracked-files=all -- ([^)]+)\)/)?.[1]
        ?.trim()
        .split(/\s+/) ?? [];
    const driftPaths = Array.from(schemaJob.matchAll(/git diff --exit-code -- ([^\n]+)/g)).flatMap(
      (match) => match[1]?.trim().split(/\s+/) ?? [],
    );

    expect(porcelainPaths).toEqual(["sdk/test/fixtures/bundled-plugin-manifests.json"]);
    expect(driftPaths).toEqual([
      "plugins/file-sync-mutagen/mutagen-versions.json",
      "docs/reference/commands.mdx",
      "docs/reference/compose-key-matrix.mdx",
    ]);
    for (const path of [...porcelainPaths, ...driftPaths]) {
      expect(schemaSection).toContain(`\`${path}\``);
    }
    expect(schemaSection).toContain("ignored derived outputs");
    expect(schemaSection).toContain("semantic comparison");
  });

  test("keeps the Bun floor decision synchronized across docs and package metadata", async () => {
    const [runbook, repository, betaDecisions, rootPackage, bunVersion] = await Promise.all([
      readText(runbookPath),
      readText(repositoryPath),
      readText(betaDecisionsPath),
      readText(rootPackagePath),
      readText(bunVersionPath),
    ]);
    const pinned = bunVersion.trim();
    const floor = `>=${pinned}`;

    const root = JSON.parse(rootPackage) as { engines: { bun: string }; workspaces: { packages: string[] } };
    expect(root.engines.bun).toBe(floor);
    const workspaceManifests = root.workspaces.packages.flatMap((pattern) =>
      Array.from(new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: repoRoot })),
    );
    expect(workspaceManifests).toContain("core/package.json");
    for (const manifest of workspaceManifests) {
      const { engines } = JSON.parse(await readText(resolve(repoRoot, manifest))) as {
        engines?: { bun?: string };
      };
      expect({ manifest, bun: engines?.bun }).toEqual({ manifest, bun: floor });
    }

    for (const surface of [runbook, betaDecisions]) {
      expect(surface).toContain(floor);
      expect(surface).toContain("--bytecode");
    }

    expect(repository).toContain(`current minimum is Bun ${pinned}`);
    expect(repository).toContain("bytecode for all six release targets");
    expect(repository).toContain("./decisions.md#bun-floor-decision");

    expect(betaDecisions).toContain("Bun floor decision");
    expect(betaDecisions).toContain("linux-x64");
    expect(betaDecisions).toContain("linux-arm64");
    expect(betaDecisions).toContain("darwin-x64");
    expect(betaDecisions).toContain("darwin-arm64");
    expect(betaDecisions).toContain("windows-x64");
  });

  test("keeps the superseded OCLIF decision historical while package metadata is uncoupled", async () => {
    const [betaDecisions, corePackage] = await Promise.all([
      readText(betaDecisionsPath),
      readText(corePackagePath),
    ]);
    const parsedCorePackage = JSON.parse(corePackage);

    expect(parsedCorePackage.dependencies["@oclif/core"]).toBeUndefined();
    expect(parsedCorePackage.dependencies["@oclif/plugin-help"]).toBeUndefined();
    expect(parsedCorePackage.devDependencies["@oclif/core"]).toBeUndefined();
    expect(parsedCorePackage.devDependencies["@oclif/plugin-help"]).toBeUndefined();
    expect(parsedCorePackage.devDependencies.oclif).toBeUndefined();

    expect(betaDecisions).toContain("OCLIF major lock decision");
    expect(betaDecisions).toContain("stay on OCLIF v4");
    expect(betaDecisions).toContain("@oclif/core ^4.11.2");
    expect(betaDecisions).toContain("oclif ^4.23.0");
    expect(betaDecisions).toContain("dual dispatch");
    expect(betaDecisions).toContain("runCompiledCli");
    expect(betaDecisions).toContain("compiled-binary dispatch parity");
  });

  test("links README through the contributor source map to the runbook and keeps PR template links", async () => {
    const readme = await readText(readmePath);
    const templates = await listPrTemplates();

    expect(readme).toContain("docs/contributing/repository.md");
    expect(await readText(repositoryPath)).toContain("[CI runbook](./ci.md)");
    expect(templates.length).toBeGreaterThan(0);

    for (const template of templates) {
      expect(await readText(template)).toContain("docs/contributing/ci.md");
    }
  });

  test("documents platform readiness", async () => {
    // Given: the contributor-facing CI runbook.
    const runbook = await readText(runbookPath);

    // When: platform-readiness pins are located.
    // Then: the runbook names the cells, virt labels, doctor, arm runner, docker fallback, and Hyper-V.
    expect(runbook).toContain("platform-readiness");
    expect(runbook).toContain("lando-virt");
    expect(runbook).toContain("scripts/platform-readiness-doctor.ts");
    expect(runbook).toContain("ubuntu-24.04-arm");
    expect(runbook).toContain("--provider=docker");
    expect(runbook).toContain("Hyper-V");
    expect(runbook).toContain("source-build prerequisites");
  });

  test("documents Drupal journey", async () => {
    // Given: the contributor-facing CI runbook.
    const runbook = await readText(runbookPath);

    // When: Drupal journey pins are located.
    // Then: the runbook names the workflow, generators, journey script, and key steps.
    expect(runbook).toContain("drupal-journey.yml");
    expect(runbook).toContain("scripts/build-drupal-journey-workflow.ts");
    expect(runbook).toContain("scripts/drupal-journey.ts");
    expect(runbook).toContain("lando info");
    expect(runbook).toContain("destroy -y");
    expect(runbook).toContain("lando-virt");
    expect(runbook).toContain("--provider=docker");
  });

  test("documents Rails journey", async () => {
    // Given: the contributor-facing CI runbook.
    const runbook = await readText(runbookPath);

    // When: Rails journey pins are located.
    // Then: the runbook names the workflow, generators, journey script, and key steps.
    expect(runbook).toContain("rails-journey.yml");
    expect(runbook).toContain("scripts/build-rails-journey-workflow.ts");
    expect(runbook).toContain("scripts/rails-journey.ts");
    expect(runbook).toContain("lando info");
    expect(runbook).toContain("lando rails");
    expect(runbook).toContain("lando bundle");
    expect(runbook).toContain("destroy -y");
    expect(runbook).toContain("lando-virt");
    expect(runbook).toContain("--provider=docker");
  });
});
