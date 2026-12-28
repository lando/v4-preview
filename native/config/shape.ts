// Build-time projection of the same input schema used by decodeLandofileLayer.
// Rows reference prior rows by index. Struct members carry presence and type.
import { SchemaAST as AST } from "effect";
import { LandofileShape } from "../../sdk/src/schema/landofile.ts";

const omittedChecks = new Set<unknown>();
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

function project(ast: AST.AST): number {
  const rules: (number | string)[] = [];
  for (const check of ast.checks ?? []) {
    checks.add(check);
    const before = rules.length;
    const { representation, message } = check.annotations ?? {};
    if (typeof message === "string") {
      if (message.startsWith("Lando does not pass host")) rules.push("assignment");
      if (message.startsWith("`disabled`")) rules.push("command");
      if (message.startsWith("A log source id")) rules.push("log");
    }
    if (ast.annotations?.identifier === "CronExpression") rules.push("cron");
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
  switch (ast._tag) {
    case "Declaration":
      if (ast.typeParameters.length !== 1 || !ast.typeParameters[0]) throw Error("Unknown declaration");
      return project(ast.typeParameters[0]);
    case "Union":
      return intern("Union", ...ast.types.map(project));
    case "Arrays": {
      if (ast.rest.length !== 1 || !ast.rest[0] || ast.elements.length > 1) throw Error("Unsupported tuple");
      return intern(
        "Array",
        project(ast.rest[0]),
        ast.elements[0] ? project(ast.elements[0]) : "-",
        ...rules,
      );
    }
    case "Objects": {
      const members = ast.propertySignatures.flatMap(({ name, type }) => [
        type.context?.isOptional ? "opt" : "req",
        String(name),
        project(type),
      ]);
      for (const { parameter, type } of ast.indexSignatures) {
        if (
          parameter._tag === "TemplateLiteral" &&
          parameter.parts[0]?._tag === "Literal" &&
          parameter.parts[0].literal === "x-" &&
          parameter.parts[1]?._tag === "String"
        )
          members.push("ext", "x-", project(type));
        else if (parameter._tag === "String") members.push("dict", project(parameter), project(type));
        else throw Error("Unknown index signature");
      }
      return intern("Object", ...members);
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
    `${omittedChecks.size} of ${checks.size} distinct AST checks omitted, excluding declaration callbacks and transforms`,
  );
if (root !== rows.size - 1) throw Error("Expected final root row");
console.log(`// Generated by shape.ts from LandofileShape
namespace config

priv fn landofile_shape() -> str {
    r#"${Array.from(rows.keys()).join("\n")}"#
}`);
