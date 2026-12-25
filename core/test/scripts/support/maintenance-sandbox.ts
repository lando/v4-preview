import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Schema from "effect/Schema";

// Drives scripts/ci-maintenance-pr.ts the way .github/workflows/_maintenance.yml does: `prepare` and
// `check` in a bump clone, then `publish` in a fresh clone of the start commit on the bump's artifact.
// Origin is a bare repository, a stub `gh` records every call, and git ignores host configuration.

const SCRIPT = resolve(import.meta.dirname, "../../../../scripts/ci-maintenance-pr.ts");
export const BRANCH = "maintenance/pins";
export const OWNED_FILE = "owned/pins.json";
const SLUG = "lando-maint";
export const BOT_IDENTITY = `${SLUG}[bot] <4242+${SLUG}[bot]@users.noreply.github.com>`;
export const APP_TOKEN = "app-token-for-publish";
const BUMP_TOKEN = "github-token-for-bump";
const REPORT_START = "<!-- maintenance-report:start -->";
const REPORT_END = "<!-- maintenance-report:end -->";
export const TITLE = "chore: bump pins";

const GhCall = Schema.Struct({
  args: Schema.Array(Schema.String),
  token: Schema.String,
  body: Schema.NullOr(Schema.String),
});
type GhCall = typeof GhCall.Type;

interface Sandbox {
  readonly root: string;
  readonly origin: string;
  readonly person: string;
  readonly bin: string;
  readonly ghState: string;
  readonly ghLog: string;
  readonly gitEnv: Readonly<Record<string, string>>;
}

interface Bump {
  readonly dir: string;
  readonly temp: string;
  readonly outputs: Readonly<Record<string, string>>;
}

interface Hooks {
  readonly prepare: string;
  readonly fresh?: boolean;
}

const ghStub = `#!/usr/bin/env bash
set -euo pipefail
json() {
  local s=$1
  s=\${s//\\\\/\\\\\\\\}
  s=\${s//\\"/\\\\\\"}
  s=\${s//$'\\n'/\\\\n}
  s=\${s//$'\\t'/\\\\t}
  printf '"%s"' "$s"
}
slurp() { local c; c=$(cat "$1"; printf x); REPLY=\${c%x}; }
args=""
title=""
body_file=""
prev=""
for a in "$@"; do
  args+="\${args:+,}$(json "$a")"
  case "$prev" in --title) title=$a ;; --body-file) body_file=$a ;; esac
  prev=$a
done
body=null
if [ -n "$body_file" ]; then slurp "$body_file"; body=$(json "$REPLY"); fi
printf '{"args":[%s],"token":%s,"body":%s}\\n' "$args" "$(json "\${GH_TOKEN-}")" "$body" >> "$GH_STUB_LOG"
state=$GH_STUB_STATE
case "$1 \${2-}" in
  "auth setup-git") ;;
  "pr list") if [ -f "$state/number" ]; then cat "$state/number"; fi ;;
  "pr view") slurp "$state/title"; title=$REPLY; slurp "$state/body"; printf '{"title":%s,"body":%s}\\n' "$(json "$title")" "$(json "$REPLY")" ;;
  "pr create") if [ -f "$state/fail-create" ]; then rm "$state/fail-create"; exit 1; fi; printf '7\\n' > "$state/number"; printf '%s' "$title" > "$state/title"; cp "$body_file" "$state/body" ;;
  "pr edit") printf '%s' "$title" > "$state/title"; cp "$body_file" "$state/body" ;;
  "api users/${SLUG}[bot]") printf '4242\\n' ;;
  *) echo "gh stub: unexpected call: $*" >&2; exit 1 ;;
esac
`;

const roots: string[] = [];

export const removeSandboxes = async (): Promise<void> => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
};

const spawn = (cwd: string, cmd: readonly string[], env: Readonly<Record<string, string>>) => {
  const proc = Bun.spawnSync([...cmd], { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
};

export const git = (sb: Sandbox, cwd: string, args: readonly string[]): string => {
  const result = spawn(cwd, ["git", ...args], sb.gitEnv);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
};

export const originHead = (sb: Sandbox, ref: string): string | undefined => {
  const result = spawn(sb.origin, ["git", "rev-parse", "--verify", "-q", `refs/heads/${ref}`], sb.gitEnv);
  return result.exitCode === 0 ? result.stdout.trim() : undefined;
};

export const isAncestor = (sb: Sandbox, ancestor: string, descendant: string): boolean =>
  spawn(sb.origin, ["git", "merge-base", "--is-ancestor", ancestor, descendant], sb.gitEnv).exitCode === 0;

export const makeSandbox = async (): Promise<Sandbox> => {
  const root = await mkdtemp(join(tmpdir(), "lando-maint-pr-"));
  roots.push(root);
  const emptyConfig = join(root, "empty.gitconfig");
  const bin = join(root, "bin");
  const ghState = join(root, "gh-state");
  await Promise.all([writeFile(emptyConfig, ""), mkdir(bin), mkdir(ghState)]);
  await writeFile(join(bin, "gh"), ghStub);
  await chmod(join(bin, "gh"), 0o755);
  const gitEnv = {
    PATH: process.env.PATH ?? "",
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Person",
    GIT_AUTHOR_EMAIL: "person@example.test",
    GIT_COMMITTER_NAME: "Person",
    GIT_COMMITTER_EMAIL: "person@example.test",
  };
  const sb: Sandbox = {
    root,
    origin: join(root, "origin.git"),
    person: join(root, "person"),
    bin,
    ghState,
    ghLog: join(root, "gh.log"),
    gitEnv,
  };
  git(sb, root, ["init", "-q", "--bare", "-b", "main", sb.origin]);
  git(sb, root, ["clone", "-q", sb.origin, sb.person]);
  await personCommit(sb, "main", { "README.md": "# Fixture\n", [OWNED_FILE]: "pin 1\n" });
  return sb;
};

export const personCommit = async (
  sb: Sandbox,
  branch: string,
  files: Readonly<Record<string, string>>,
): Promise<string> => {
  git(sb, sb.person, ["fetch", "-q", "origin"]);
  const exists = originHead(sb, branch) !== undefined;
  git(sb, sb.person, ["checkout", "-q", "-B", branch, ...(exists ? [`origin/${branch}`] : [])]);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(sb.person, path, ".."), { recursive: true });
    await writeFile(join(sb.person, path), content);
  }
  git(sb, sb.person, ["add", "-A"]);
  git(sb, sb.person, ["commit", "-q", "-m", `person edits ${Object.keys(files).join(", ")}`]);
  git(sb, sb.person, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
  return git(sb, sb.person, ["rev-parse", "HEAD"]);
};

// A published proposal: the rolling branch carries `pin 2` and, when `body` is given, has an open PR.
export const seedRollingBranch = async (sb: Sandbox, body: string | undefined): Promise<string> => {
  git(sb, sb.person, ["fetch", "-q", "origin"]);
  git(sb, sb.person, ["checkout", "-q", "-B", BRANCH, "origin/main"]);
  const head = await personCommit(sb, BRANCH, { [OWNED_FILE]: "pin 2\n" });
  if (body !== undefined) {
    await Promise.all([
      writeFile(join(sb.ghState, "number"), "7\n"),
      writeFile(join(sb.ghState, "title"), TITLE),
      writeFile(join(sb.ghState, "body"), body),
    ]);
  }
  return head;
};

const scriptEnv = (sb: Sandbox, temp: string, extra: Readonly<Record<string, string>>) => {
  const { NODE_PRESERVE_SYMLINKS: _, ...inherited } = process.env;
  return {
    ...inherited,
    PATH: `${sb.bin}:${process.env.PATH ?? ""}`,
    GIT_CONFIG_GLOBAL: sb.gitEnv.GIT_CONFIG_GLOBAL ?? "",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GH_STUB_LOG: sb.ghLog,
    GH_STUB_STATE: sb.ghState,
    RUNNER_TEMP: temp,
    GITHUB_OUTPUT: join(temp, "github-output"),
    MAINT_BRANCH: BRANCH,
    MAINT_OWNED_PATHS: "owned",
    ...extra,
  };
};

interface Invocation {
  readonly dir: string;
  readonly temp: string;
  readonly mode: "prepare" | "check" | "apply" | "publish";
  readonly env: Readonly<Record<string, string>>;
}

const runMode = (sb: Sandbox, run: Invocation) =>
  spawn(run.dir, ["bun", SCRIPT, run.mode], scriptEnv(sb, run.temp, run.env));

export const writeOwned = (content: string): string => `printf '%s\\n' '${content}' > ${OWNED_FILE}`;
export const checkHook = (title: string, report: string): string =>
  `printf '%s\\n' '${title}' > "$MAINT_TITLE_FILE"\nprintf '%s\\n' '${report}' > "$MAINT_BODY_FILE"`;

export const prepare = async (sb: Sandbox, hooks: Hooks): Promise<Bump> => {
  const dir = await mkdtemp(join(sb.root, "bump-"));
  const temp = await mkdtemp(join(sb.root, "bump-temp-"));
  git(sb, sb.root, ["clone", "-q", sb.origin, dir]);
  const result = runMode(sb, {
    dir,
    temp,
    mode: "prepare",
    env: {
      GH_TOKEN: BUMP_TOKEN,
      MAINT_FRESH_SNAPSHOT: String(hooks.fresh ?? false),
      MAINT_PREPARE: hooks.prepare,
    },
  });
  if (result.exitCode !== 0) throw new Error(`prepare failed: ${result.stderr}`);
  const output = await readFile(join(temp, "github-output"), "utf8");
  const outputs = Object.fromEntries(
    output
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  return { dir, temp, outputs };
};

export const check = (sb: Sandbox, bump: Bump, hook: string) =>
  runMode(sb, { ...bump, mode: "check", env: { MAINT_CHECK_AND_REPORT: hook } }).exitCode;

export const prepareAndCheck = async (sb: Sandbox, hooks: Hooks, report: string): Promise<Bump> => {
  const bump = await prepare(sb, hooks);
  if (bump.outputs.changed !== "true") throw new Error("prepare found no proposal");
  if (check(sb, bump, checkHook(TITLE, report)) !== 0) throw new Error("check failed");
  return bump;
};

// A later job: a fresh clone of the start commit with the bump job's artifact downloaded.
const receiveProposal = async (sb: Sandbox, bump: Bump, job: string) => {
  const dir = await mkdtemp(join(sb.root, `${job}-`));
  const temp = await mkdtemp(join(sb.root, `${job}-temp-`));
  git(sb, sb.root, ["clone", "-q", sb.origin, dir]);
  git(sb, dir, ["checkout", "-q", "--detach", bump.outputs["start-revision"] ?? ""]);
  await cp(join(bump.temp, "maintenance-proposal"), join(temp, "maintenance-proposal"), { recursive: true });
  return { dir, temp };
};

export const apply = async (sb: Sandbox, bump: Bump) => {
  const job = await receiveProposal(sb, bump, "verify");
  return { ...runMode(sb, { ...job, mode: "apply", env: {} }), dir: job.dir };
};

export const publish = async (sb: Sandbox, bump: Bump, fresh = false) => {
  const { dir, temp } = await receiveProposal(sb, bump, "publish");
  const callsBefore = (await ghCalls(sb)).length;
  const result = runMode(sb, {
    dir,
    temp,
    mode: "publish",
    env: {
      GH_TOKEN: APP_TOKEN,
      MAINT_APP_SLUG: SLUG,
      MAINT_FRESH_SNAPSHOT: String(fresh),
      MAINT_BASE_REVISION: bump.outputs["base-revision"] ?? "",
      MAINT_START_REVISION: bump.outputs["start-revision"] ?? "",
      MAINT_BRANCH_HEAD: bump.outputs["branch-head"] ?? "",
    },
  });
  return { ...result, calls: (await ghCalls(sb)).slice(callsBefore) };
};

const ghCalls = async (sb: Sandbox): Promise<readonly GhCall[]> => {
  const log = await readFile(sb.ghLog, "utf8").catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
    throw error;
  });
  return log
    .split("\n")
    .filter(Boolean)
    .map((line) => Schema.decodeUnknownSync(GhCall)(JSON.parse(line)));
};

export const prWrites = (calls: readonly GhCall[]): readonly GhCall[] =>
  calls.filter((call) => call.args[0] === "pr" && (call.args[1] === "create" || call.args[1] === "edit"));

export const section = (report: string): string => `${REPORT_START}\n${report}\n${REPORT_END}`;
