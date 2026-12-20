// Also loaded from the trusted base by the edited-event listener, before dependency installation.
export const repository = "lando/v4-preview";
export const liveGuides = {
  id: "live-guides",
  label: "Live guides",
  detail: "Linux smoke tests and changed guides, including PR-deferred scenarios",
};
export const workflowPath = ".github/workflows/ci-defer.yml";
export const runTitle = (number: string | number, sha: string) =>
  `${liveGuides.label} · draft #${number} · ${sha}`;
const summary = (sha: string) => `Run optional CI early · ${sha.slice(0, 7)}`;

const start = "<!-- ci-defer:";
const end = "<!-- /ci-defer -->";
const marker = /^CI-Defer:[ \t]*(.*)$/gim;
const shaPattern = /^[0-9a-f]{40}$/;

export const checklist = (number: number, sha: string, checked = false) => `${start}${sha} -->
<details>
<summary>${summary(sha)}</summary>

With write access, check a box to run it on this draft. Required CI still runs when it’s ready for review.

- [${checked ? "x" : " "}] **${liveGuides.label}** (${liveGuides.detail}) <!-- ${liveGuides.id} -->

[View ${liveGuides.label} in PR checks](https://github.com/${repository}/pull/${number}/checks) · After a push, refresh with \`bun run ci-defer ${number}\`.

</details>
${end}`;

// Only accept a single intact generated section. Never interpret arbitrary task lists as CI requests.
export const section = (body: string, number: number) => {
  const from = body.indexOf(start);
  const to = body.indexOf(end);
  if (from < 0 && to < 0) return;
  const sha = body.slice(from + start.length, from + start.length + 40);
  const block = body
    .slice(from, to + end.length)
    .replaceAll("\r\n", "\n")
    .replaceAll("- [X]", "- [x]");
  const checked = block.includes("- [x]");
  if (
    from < 0 ||
    to < from ||
    from !== body.lastIndexOf(start) ||
    to !== body.lastIndexOf(end) ||
    (from > 0 && body[from - 1] !== "\n") ||
    !/^(?:\r?\n|$)/.test(body.slice(to + end.length)) ||
    !shaPattern.test(sha) ||
    block !== checklist(number, sha, checked)
  ) {
    throw new Error("The optional CI section has changed. Remove it and run ci-defer again.");
  }
  return { from, to: to + end.length, sha, checked };
};

export const prepareBody = (body: string, number: number, sha: string): string => {
  if (!shaPattern.test(sha)) throw new Error("Expected a full PR head SHA.");
  const current = section(body, number);
  const markers = [...body.matchAll(marker)];
  const line = markers[0];
  if (markers.length > 1 || (line && (current || line[1]?.trim() !== liveGuides.id)))
    throw new Error(`Use only one CI-Defer: ${liveGuides.id} line.`);
  if (current?.sha === sha) return body;
  const newline = body.includes("\r\n") ? "\r\n" : "\n";
  const block = checklist(number, sha).replaceAll("\n", newline);
  if (current) return body.slice(0, current.from) + block + body.slice(current.to);
  if (!line) return body + (body ? newline.repeat(2) : "") + block;
  return body.slice(0, line.index) + block + body.slice(line.index + line[0].length);
};

export type Pull = {
  number: number;
  state: string;
  draft: boolean;
  body: string | null;
  head: { sha: string; repo: { full_name: string } | null };
  base: { ref: string };
};

export const eligibleDraft = (pr: Pull, number: number) =>
  pr.number === number &&
  Number.isSafeInteger(number) &&
  number > 0 &&
  pr.state === "open" &&
  pr.draft === true &&
  pr.base.ref === "main" &&
  pr.head.repo?.full_name === repository &&
  shaPattern.test(pr.head.sha);

export const api = <T>(path: string, body?: string): T => {
  const endpoint = `repos/${repository}${path ? `/${path}` : ""}`;
  const args = ["gh", "api", "--hostname", "github.com", endpoint];
  if (body !== undefined) args.push("--method", "PATCH", "--input", "-");
  const result = Bun.spawnSync(args, {
    stdin: body === undefined ? "ignore" : Buffer.from(JSON.stringify({ body })),
    stdout: "pipe",
    stderr: "inherit",
  });
  if (result.exitCode !== 0)
    throw new Error("GitHub request failed. Check gh auth status and your PR access.");
  return JSON.parse(result.stdout.toString());
};

const main = () => {
  const [arg, extra] = Bun.argv.slice(2);
  if (!arg || !/^[1-9]\d*$/.test(arg) || !Number.isSafeInteger(Number(arg)) || extra !== undefined)
    throw new Error("Usage: bun run ci-defer <PR number>");
  const path = `pulls/${arg}`;
  const pr = api<Pull>(path);
  if (!eligibleDraft(pr, Number(arg)))
    throw new Error(`Choose an open draft from ${repository} targeting main.`);
  if (api<{ permissions?: { push: boolean } }>("").permissions?.push !== true)
    throw new Error(`Sign in to GitHub CLI with write access to ${repository}.`);
  const body = prepareBody(pr.body ?? "", pr.number, pr.head.sha);
  if (body !== pr.body) {
    // Avoid overwriting an intervening edit or attaching the old checklist to a new head.
    const fresh = api<Pull>(path);
    if (fresh.head.sha !== pr.head.sha || fresh.body !== pr.body || !eligibleDraft(fresh, pr.number))
      throw new Error("The PR changed. Review it and run ci-defer again.");
    api(path, body);
  }
  console.log(
    `Open “${summary(pr.head.sha)}” at https://github.com/${repository}/pull/${arg}. Check a box to run early or follow PR checks for an existing request.`,
  );
};

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Could not prepare the checklist.");
    process.exitCode = 1;
  }
}
