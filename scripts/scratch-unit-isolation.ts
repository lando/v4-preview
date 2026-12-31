/**
 * Offline acceptance fixture. Only the disposable runtime's provisioner can attest isolation,
 * write recipeYaml to ./scratch-isolation/recipe.yml under a new private root, then
 * pass argv to the current compiled CLI there, with stdin closed and a clean environment.
 * Keep stdout private. Only return advisory counts and exit status. Verify teardown of the owned scratch,
 * roots and engine independently. A zero exit alone never establishes cleanup.
 */
import { SaxesParser } from "saxes";
import { TEST_SELECTIONS, type TestSelection } from "./test-selections.ts";

interface Inputs {
  readonly tree: string;
  readonly lockSha256: string;
  readonly bun: string;
  readonly image: string;
}

// Trusted observations from the provisioner, never repository variables or CLI flags.
// The image must contain a fresh indexed source export at /ci/source, Git, Bun,
// frozen dependencies and codegen output. No parent repository or Git remote.
interface Preparation extends Inputs {
  readonly runtime: "exclusive-disposable";
  readonly privateRoots: true;
  readonly frozenInstall: true;
  readonly codegen: true;
  readonly credentials: false;
  readonly hostMounts: false;
  readonly network: "offline";
  readonly target: "linux-x64";
  readonly runId: string;
}

// Caller-supplied preparation, cleanup and test output cannot authenticate a live run.
const advisory = { advisory: true, provenance: "unverified" } as const;
const blocked = (reason: string) => ({ ...advisory, status: "blocked" as const, reason });

export const planScratchIsolation = (pins: Inputs, prepared?: Preparation) => {
  if (
    prepared?.runtime !== "exclusive-disposable" ||
    prepared.privateRoots !== true ||
    prepared.frozenInstall !== true ||
    prepared.codegen !== true ||
    prepared.credentials !== false ||
    prepared.hostMounts !== false ||
    prepared.network !== "offline" ||
    prepared.target !== "linux-x64" ||
    !/^[a-f0-9]{32}$/.test(prepared.runId)
  )
    return blocked(
      "Require an exclusive offline Linux x64 runtime, private roots, frozen install, codegen and no host mounts or credentials.",
    );

  if (
    !/^[a-f0-9]{40}$/.test(pins.tree) ||
    !/^[a-f0-9]{64}$/.test(pins.lockSha256) ||
    !/^\d+\.\d+\.\d+$/.test(pins.bun) ||
    !/^localhost\/lando-unit-isolation@sha256:[a-f0-9]{64}$/.test(pins.image) ||
    prepared.tree !== pins.tree ||
    prepared.bun !== pins.bun ||
    prepared.lockSha256 !== pins.lockSha256 ||
    prepared.image !== pins.image
  )
    return blocked("Prepared image, Git tree, lockfile and Bun must match the reviewed pins.");

  const selection: TestSelection | undefined = TEST_SELECTIONS.find(({ id }) => id === "unit-isolation");
  if (!selection?.noOrphans || selection.liveProvider || selection.runner || !selection.paths.length)
    return blocked("Expected the non-live unit-isolation selection.");

  const recipe = {
    id: "scratch-isolation",
    title: "Scratch unit isolation",
    description: "Run the repository isolation selection in a prepared image.",
    version: "1.0.0",
    config: {
      agentEnv: { enabled: false },
      router: { enabled: false },
      services: {
        check: {
          type: "compose",
          image: pins.image,
          pull_policy: "never",
          appMount: false,
          working_dir: "/ci/source",
          entrypoint: ["/bin/sleep"],
          command: ["infinity"],
        },
      },
    },
  };
  const marker = `unit-isolation ${prepared.runId} ${pins.tree} ${pins.lockSha256} ${pins.bun} ${pins.image}`;
  const command = guestCommand(pins, marker);
  return {
    ...advisory,
    status: "planned" as const,
    runId: prepared.runId,
    marker,
    pins,
    recipeYaml: Bun.YAML.stringify(recipe, null, 2),
    files: selection.paths,
    argv: ["run", "--from", "./scratch-isolation", "--no-mount", "--service", "check", "--", ...command],
  };
};

type Plan = Extract<ReturnType<typeof planScratchIsolation>, { status: "planned" }>;

export const assessScratchIsolation = (
  plan: Plan,
  observation: {
    readonly runId: string;
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly cleanup: "verified" | "failed" | "unknown";
  },
) => {
  const { runId, exitCode, cleanup, stdout } = observation;
  if (runId !== plan.runId) return blocked("Evidence belongs to another runtime.");
  const header = `${plan.marker}\n`;
  const report = stdout.startsWith(header) ? readReport(stdout.slice(header.length), plan.files) : undefined;
  return {
    ...advisory,
    status:
      exitCode === 0 && cleanup === "verified" && report ? "observation-complete" : "observation-incomplete",
    runId,
    exitCode,
    cleanup,
    passed: report?.passed ?? 0,
    skipped: report?.skipped ?? 0,
    reportComplete: report !== undefined,
  };
};

// Validate only the Bun unit-isolation format. Each suite counts all its descendants.
function readReport(xml: string, files: readonly string[]) {
  const passedFiles = new Set<string>();
  const suites: { file: string | undefined; tests: string; skipped: string; start: number; skips: number }[] =
    [];
  let count = 0;
  let skips = 0;
  let current: string | undefined;
  let skipped = false;
  let invalid = false;
  try {
    const parser = new SaxesParser();
    parser.on("opentag", ({ name, attributes: a }) => {
      const parentFile = suites.at(-1)?.file;
      if (parentFile !== undefined && a.file !== undefined && a.file !== parentFile) invalid = true;
      if (name === "testsuites" || name === "testsuite") {
        const root = suites.length === 0;
        if (
          current !== undefined ||
          root !== (name === "testsuites") ||
          (root && a.name !== "bun test") ||
          (a.file !== undefined && !files.includes(a.file)) ||
          a.failures !== "0" ||
          (a.errors !== undefined && a.errors !== "0")
        )
          invalid = true;
        suites.push({
          file: a.file ?? parentFile,
          tests: a.tests ?? "",
          skipped: a.skipped ?? "",
          start: count,
          skips,
        });
      } else if (
        name === "testcase" &&
        suites.length &&
        current === undefined &&
        a.file &&
        files.includes(a.file)
      ) {
        current = a.file;
        skipped = false;
      } else if (name === "skipped" && current !== undefined && !skipped) {
        skipped = true;
      } else invalid = true;
    });
    parser.on("closetag", ({ name }) => {
      if (name === "testcase" && current !== undefined) {
        count++;
        if (skipped) skips++;
        else passedFiles.add(current);
        current = undefined;
      } else if (name === "testsuite" || name === "testsuites") {
        const suite = suites.pop();
        if (
          !suite ||
          suite.tests !== String(count - suite.start) ||
          suite.skipped !== String(skips - suite.skips)
        )
          invalid = true;
      }
    });
    parser.write(xml).close();
    if (invalid || count === skips || files.some((file) => !passedFiles.has(file))) return undefined;
    return { passed: count - skips, skipped: skips };
  } catch {
    // Never expose parser errors containing private report text.
    return undefined;
  }
}

function guestCommand(pins: Inputs, marker: string): readonly string[] {
  return [
    "/bin/sh",
    "-ec",
    `
fail() { printf '%s\\n' "$1" >&2; exit 1; }
[ "$(git rev-parse --show-toplevel)" = "$PWD" ] || fail 'Expected the private export root.'
[ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] || fail 'Expected Linux x64.'
[ "$(cat .bun-version)" = "$3" ] && [ "$(bun --version)" = "$3" ] || fail 'Unexpected Bun version.'
printf '%s  bun.lock\\n' "$2" | sha256sum -c - >&2
actual_tree=$(git write-tree)
[ "$actual_tree" = "$1" ] || fail 'Unexpected Git index tree.'
git diff --quiet -- || fail 'Tracked worktree files differ from the index.'
untracked=$(git ls-files --others --exclude-standard)
[ -z "$untracked" ] || fail 'Unexpected untracked worktree files.'
umask 077
results=$(mktemp -d "/tmp/lando-unit-isolation.XXXXXXXX")
trap 'rm -rf -- "$results"' 0
LANDO_TEST_RESULTS_DIR="$results" bun run test:selection unit-isolation >&2
report="$results/unit-isolation.xml"
[ -s "$report" ] || fail 'Missing JUnit report.'
printf '%s\\n' "$4"
cat -- "$report"
`,
    "lando-unit-isolation",
    pins.tree,
    pins.lockSha256,
    pins.bun,
    marker,
  ];
}
