import type { HostApprovalRequest } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";

const LONG_BLANK_RUN = /[^\S\n]{20,}|\u2800{3,}/gu;
const showBlankRuns = (text: string) => text.replace(LONG_BLANK_RUN, (run) => `[${run.length} spaces]`);

/**
 * A `detail` is a sentence, then lines whose indentation says whose words they are: four spaces or more
 * for the project's own text, two for what Lando says about it. So nothing the project writes can pass
 * for Lando's words, and `exactText` and `quoted` are the only ways to put its text in.
 *
 * `exactText` keeps every character that does something. A long run of blanks, which could push the
 * rest out of sight, is counted instead.
 */
export const exactText = (text: string): readonly string[] => {
  const lines: string[] = [];
  let blank = 0;
  const flush = () => {
    if (blank > 2) lines.push(`    (${blank} blank lines)`);
    else for (let count = 0; count < blank; count += 1) lines.push("");
    blank = 0;
  };
  for (const line of text.replace(/\n$/u, "").split("\n")) {
    if (line.trim() === "") {
      blank += 1;
      continue;
    }
    flush();
    lines.push(`    ${showBlankRuns(line.replaceAll("\t", "    ").trimEnd())}`);
  }
  flush();
  return lines;
};

/** Text from the project inside a sentence of Lando's, always on one line. */
export const quoted = (text: string): string =>
  escapeDiagnosticText(showBlankRuns(text === text.trim() && text !== "" ? text : JSON.stringify(text)));

export const approvalDetail = (headline: string, ...body: readonly string[]): string =>
  [headline, ...body].join("\n");

export const typeScriptApproval = (file: string): HostApprovalRequest => ({
  kind: "typescript",
  file,
  path: [],
  detail: approvalDetail(
    "Run this TypeScript Landofile whenever Lando reads the app",
    "  A change to it, or to a file it imports, asks again.",
  ),
});

export const gitCredentialsApproval = (
  origin: Pick<HostApprovalRequest, "file" | "path">,
  { url, authentication }: { readonly url: string; readonly authentication: "ssh" | "https-challenge" },
): HostApprovalRequest => ({
  kind: "git-credentials",
  file: origin.file,
  path: origin.path,
  detail: approvalDetail(
    `Use your ${authentication === "ssh" ? "SSH keys" : "saved Git credentials"} to download this repository`,
    ...exactText(url),
  ),
});
