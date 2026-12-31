import { SaxesParser } from "saxes";

const digest = (value: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
const reject = (): never => {
  throw new Error("Incomplete or unsuccessful Bun unit report");
};

/** Only Bun's successful JUnit dialect. Validate the document and its totals
 * before using identities as evidence. Never return raw test names or XML. */
export const summarizeUnitReport = (
  xml: string,
  files: readonly string[],
  hosted?: { runId: string; commit: string },
) => {
  const remaining = new Set(files);
  if (!remaining.size || remaining.size !== files.length) reject();
  const identities: string[] = [];
  let skipped = 0;
  const suites: { name: string; file: string; end: number; skips: number }[] = [];
  let current: { name: string; line: string; skip: boolean } | undefined;

  // Bun adds these properties once per file under Actions, outside case identity.
  let properties: Map<string, string> | undefined;
  let inProperty = false;
  let hasMetadata = false;
  const parser = new SaxesParser({ xmlns: false });
  parser.on("doctype", reject);
  parser.on("cdata", reject);
  parser.on("text", (text) => {
    if (text.trim()) reject();
  });
  parser.on("opentag", ({ name, attributes: a }) => {
    if (
      a.status !== undefined ||
      a.result !== undefined ||
      (a.errors ?? "0") !== "0" ||
      (a.failures ?? "0") !== "0"
    )
      return reject();
    if (properties) {
      if (name !== "property" || inProperty || !a.name || properties.has(a.name) || !a.value) return reject();
      if (a.name === "commit") {
        if (!/^[a-f0-9]{40}$/u.test(a.value)) return reject();
      } else if (
        a.name !== "ci" ||
        !/^https:\/\/github\.com\/lando\/v4-preview\/actions\/runs\/[1-9]\d*$/u.test(a.value)
      )
        return reject();
      properties.set(a.name, a.value);
      inProperty = true;
      return;
    }
    if (name === "properties") {
      if (current || suites.length !== 2 || hasMetadata) return reject();
      properties = new Map();
      return;
    }
    if (name === "skipped") {
      if (!current || current.skip || (a.message !== undefined && a.message !== "TODO")) return reject();
      current.skip = true;
      skipped++;
      return;
    }
    if (current) return reject();
    const file = (a.file ?? "").replaceAll("\\", "/").replace(/^\.\//u, "");
    if (suites.length >= 2 && file !== suites[1]?.file) return reject();
    if (name === "testcase") {
      if (suites.length < 2 || !a.name || (a.line !== undefined && !/^[1-9]\d*$/u.test(a.line)))
        return reject();
      current = { name: a.name, line: a.line ?? "", skip: false };
      return;
    }
    if (name !== (suites.length ? "testsuite" : "testsuites")) return reject();
    if (suites.length === 1 && !remaining.delete(file)) return reject();
    if (
      !a.name ||
      a.failures !== "0" ||
      !/^[1-9]\d*$/u.test(a.tests ?? "") ||
      !/^\d+$/u.test(a.skipped ?? "")
    )
      return reject();
    suites.push({
      name: a.name,
      file,
      end: identities.length + Number(a.tests),
      skips: skipped + Number(a.skipped),
    });
  });
  parser.on("closetag", ({ name }) => {
    if (name === "property") {
      inProperty = false;
      return;
    }
    if (name === "properties") {
      if (!properties?.size) return reject();
      if (
        hosted &&
        (properties.get("commit") !== hosted.commit ||
          properties.get("ci") !== `https://github.com/lando/v4-preview/actions/runs/${hosted.runId}`)
      )
        return reject();
      properties = undefined;
      hasMetadata = true;
      return;
    }
    if (name === "skipped") return;
    if (name === "testcase") {
      // Bun omits lines for some nested cases, including expression-bodied describe callbacks.
      if (!current || (!current.line && !current.skip && suites.length === 2)) return reject();
      identities.push(
        digest([
          suites[1]?.file,
          suites.slice(2).map((s) => s.name),
          current.name,
          current.line,
          current.skip,
        ]),
      );
      current = undefined;
      return;
    }
    if (suites.length === 2) {
      if (hosted && !hasMetadata) return reject();
      hasMetadata = false;
    }
    const suite = suites.pop();
    if (suite?.end !== identities.length || suite.skips !== skipped) reject();
  });
  try {
    parser.write(xml).close();
  } catch {
    // Saxes errors may quote untrusted report contents.
    return reject();
  }
  if (remaining.size || !identities.length) return reject();
  return { cases: identities.length, skipped, caseDigest: digest(identities.sort()) };
};
