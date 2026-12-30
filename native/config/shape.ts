// Build-time projection of the same input schema used by decodeLandofileLayer.
// Rows reference prior rows by index. Struct members carry presence and type.
// Object req/opt member order is the effective-document field-order policy.
import { SchemaAST as AST } from "effect";
import { LandofileShape } from "../../sdk/src/schema/landofile.ts";

const omittedChecks = new Set<unknown>();
const partialChecks = new Set<unknown>();
const structured = new Map<string, number>();
const checks = new Set<unknown>();
const rows = new Map<string, number>();
function intern(...tokens: (string | number)[]) {
  if (tokens.some((part) => !/^[A-Za-z0-9_:.+*?/-]+$/.test(String(part))))
    throw Error(`Unencodable schema tokens ${tokens}`);
  const row = tokens.join(" ");
  const index = rows.get(row) ?? rows.size;
  rows.set(row, index);
  return index;
}

function project(ast: AST.AST, site = ""): number {
  let structuredRule: string | undefined;
  function register(index: number) {
    if (structuredRule) {
      if (structured.has(structuredRule) && structured.get(structuredRule) !== index)
        throw Error("Ambiguous check row");
      structured.set(structuredRule, index);
    }
    return index;
  }
  const rules: (number | string)[] = [];
  for (const check of ast.checks ?? []) {
    checks.add(check);
    const before = rules.length;
    const { representation, message } = check.annotations ?? {};
    const expected = String(check.annotations?.expected ?? "");
    const idHint = check.annotations?.identifier;
    if (idHint === "LandofileRecipeProvenance" || idHint === "RecipeServiceMap") {
      structuredRule = idHint;
      continue;
    }
    if (message === "Environment value exceeds the 1048576-byte expression output budget.") {
      structuredRule = "EnvironmentBudget";
      continue;
    }
    if (check.annotations === undefined) {
      if (["services.*.sqlite.path", "services.*.dotenv.file", "services.*.dotenv.seed"].includes(site))
        rules.push("relativeFile");
      if (["services.*.appMount.excludes[]", "services.*.appMount.includes[]"].includes(site))
        rules.push("mountEntry");
    }
    if (expected.startsWith("an integer limit") || expected.startsWith("an integer process"))
      rules.push("integerText");
    if (expected.startsWith("a device count")) rules.push("deviceCount");
    if (typeof message === "string") {
      if (message.startsWith("Expected a whole IPv4")) rules.push("bindAddress");
      if (message.startsWith("Expected a valid bare secret")) rules.push("reference");
      if (message.startsWith("Expected a valid container image")) rules.push("image");
      if (message.startsWith("Recipe version must")) rules.push("semver");
      if (message.startsWith("Version must be a semver")) rules.push("semverCore");
      // These parsers recognize common authoring errors but cannot replace the
      // complete npm, WHATWG URL and Git locator grammars.
      if (message.startsWith("lando must be a valid npm")) {
        rules.push("range");
        partialChecks.add(check);
      }
      if (message.startsWith("Supply an absolute HTTP") || message.startsWith("docsUrl must")) {
        rules.push(message.startsWith("docsUrl must") ? "docsUrl" : "httpUrl");
        partialChecks.add(check);
      }
      if (
        message.startsWith("Git source") ||
        message.startsWith("An HTTPS git") ||
        message.startsWith("An SSH git")
      ) {
        if (!rules.includes("gitLocator")) rules.push("gitLocator");
        partialChecks.add(check);
        continue;
      }
      if (message.startsWith("Lando does not pass host")) rules.push("assignment");
      if (message.startsWith("`disabled`")) rules.push("command");
      if (message.startsWith("A log source id")) rules.push("log");
    }
    if (ast.annotations?.identifier === "CronExpression") {
      rules.push("cron");
      partialChecks.add(check);
    }
    if (ast.annotations?.identifier === "ScheduleConfig") rules.push("uniqueJobs");
    if (String(check.annotations?.expected).startsWith("a non-negative CPU count") && ast._tag === "String")
      rules.push("cpu");
    if (typeof message === "string" && message.startsWith("uploadDirs entries")) rules.push("upload");
    if (!representation) {
      if (rules.length === before && !(typeof message === "string" && message.startsWith("`console`")))
        omittedChecks.add(check);
      continue;
    }
    const { id, payload } = representation;
    function field(name: string) {
      const value = payload && typeof payload === "object" ? Reflect.get(payload, name) : undefined;
      if (typeof value !== "string" && typeof value !== "number") throw Error(`Invalid ${id}.${name}`);
      return value;
    }
    switch (id) {
      case "effect/schema/isInt":
        rules.push("int");
        break;
      case "effect/schema/isBetween":
        rules.push("between", field("minimum"), field("maximum"));
        break;
      case "effect/schema/isGreaterThanOrEqualTo":
        rules.push("min", field("minimum"));
        break;
      case "effect/schema/isGreaterThan":
        rules.push("gt", field("exclusiveMinimum"));
        break;
      case "effect/schema/isMinLength":
        rules.push("minLength", field("minLength"));
        break;
      case "effect/schema/isMaxLength":
        rules.push("maxLength", field("maxLength"));
        break;
      case "effect/schema/isStartingWith":
        rules.push("prefix", field("startsWith"));
        break;
      case "effect/schema/isFinite":
        // Scalar parsing already rejects nonfinite numbers.
        continue;
      case "effect/schema/isPattern":
        if (field("source") === "^(?!=)") rules.push("envNonempty");
        if (field("source") === "^(?!__proto__=)") rules.push("envReserved");
        if (field("source") === "^(?!__proto__(?:=|$))") rules.push("labelReserved");
        if (field("source") === "^[^=]") rules.push("labelNonempty");
        if (field("source") === "^every_(?:[0-9]+[wdhms])+$") rules.push("timedPull");
        if (field("source") === "^\\/[^\\0\\\\]*$") rules.push("containerPath");
        if (String(field("source")).startsWith("^\\/(?:[A-Za-z0-9_-]")) rules.push("imagePath");
        if (field("source") === "^[A-Za-z_][A-Za-z0-9_]*$") rules.push("envName");
        if (field("source") === "^[A-Za-z][A-Za-z0-9_-]*$") rules.push("extension");
        if (field("source") === "^[A-Za-z0-9-]+$") rules.push("header");
        if (field("source") === "^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$") rules.push("recipe");
        if (field("source") === "^sha256:[0-9a-f]{64}$") rules.push("sha256");
        if (String(field("source")).includes("(http|https|tcp|udp):")) rules.push("endpoint");
        if (String(field("source")).startsWith("^[A-Za-z0-9_][A-Za-z0-9_.-]*")) rules.push("user");
        if (field("source") === "\\S") rules.push("nonblank");
        if (field("source") === "^(?!__proto__=)[^=]+=") rules.push("assignment");
        if (field("source") === "^[a-z]+$") rules.push("lowercase");
        if (field("source") === "^\\/") rules.push("prefix", "/");
        if (String(field("source")).startsWith("^(?:[Tt]")) rules.push("boolText");
        break;
    }
    if (rules.length === before) omittedChecks.add(check);
  }
  // Only the disposable comparison build runs approximate predicates.
  // Mark the entire scalar even when several SDK checks share one predicate.
  if (ast.checks?.some((check) => partialChecks.has(check))) {
    if (ast._tag !== "String") throw Error("Unsupported approximate check site");
    // A bounded handler owns the whole scalar. Fail generation on an
    // additional predicate until that handler accounts for it too.
    const bounded = new Map([
      ["range", "range"],
      ["cron", "cron"],
      ["httpUrl", "httpUrl"],
      ["docsUrl", "docsUrl"],
      ["minLength 1 gitLocator", "gitLocator"],
    ]);
    const rule = bounded.get(rules.join(" "));
    if (!rule) throw Error(`Unreviewed bounded predicates at ${site}`);
    if (!Bun.argv.includes("--experimental-characterization")) return intern("String", "bounded", rule);
  }
  switch (ast._tag) {
    case "Declaration":
      if (ast.typeParameters.length !== 1 || !ast.typeParameters[0]) throw Error("Unknown declaration");
      return project(ast.typeParameters[0], site);
    case "Union":
      return register(intern("Union", ...ast.types.map((type) => project(type, site))));
    case "Arrays": {
      if (ast.rest.length !== 1 || !ast.rest[0] || ast.elements.length > 1) throw Error("Unsupported tuple");
      return intern(
        "Array",
        project(ast.rest[0], `${site}[]`),
        ast.elements[0] ? project(ast.elements[0], `${site}[]`) : "-",
        ...rules,
      );
    }
    case "Objects": {
      const members = ast.propertySignatures.flatMap(({ name, type }) => [
        type.context?.isOptional ? "opt" : "req",
        String(name),
        project(type, site ? `${site}.${String(name)}` : String(name)),
      ]);
      for (const { parameter, type } of ast.indexSignatures) {
        if (
          parameter._tag === "TemplateLiteral" &&
          parameter.parts[0]?._tag === "Literal" &&
          parameter.parts[0].literal === "x-" &&
          parameter.parts[1]?._tag === "String"
        )
          members.push("ext", "x-", project(type));
        else if (parameter._tag === "String")
          members.push("dict", project(parameter), project(type, `${site}.*`));
        else throw Error("Unknown index signature");
      }
      return register(intern("Object", ...members));
    }
    case "Literal":
      return intern(typeof ast.literal === "string" ? "Literal" : "Constant", String(ast.literal));
    case "Number":
    case "String":
    case "Boolean":
    case "Null":
    case "Unknown":
    case "Never":
      return intern(ast._tag, ...rules);
    default:
      throw Error(`Unhandled schema ${ast._tag}`);
  }
}

const root = project(AST.toEncoded(LandofileShape.ast));
if (Bun.argv.includes("--audit"))
  console.error(
    `${omittedChecks.size} of ${checks.size} distinct AST checks omitted, ${partialChecks.size} bounded, excluding declaration callbacks and transforms`,
  );
if (partialChecks.size !== 8) throw Error("Review changed approximate check coverage");
if (omittedChecks.size > 0) throw Error("Unmapped SDK checks in the encoded Landofile shape");
if (structured.size !== 3) throw Error("Expected all structured refinements");
if (root !== rows.size - 1) throw Error("Expected final root row");
console.log(`// Generated by shape.ts from LandofileShape
namespace config

${[...structured].map(([name, index]) => `priv fn is${name}(index: u64) -> bool { index == ${index} }`).join("\n")}

priv fn landofile_shape() -> str {
    r#"${Array.from(rows.keys()).join("\n")}"#
}`);
