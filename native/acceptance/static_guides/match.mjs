// Only the regex and nested not operators appear in the frozen guide plan.
// Use the same ECMAScript RegExp semantics as scripts/guides/test-render.ts.
function matches(text, rule) {
  return Object.entries(rule).every(([key, value]) => {
    if (key === "regex") return new RegExp(value).test(text);
    if (key === "not") return !matches(text, value);
    throw new Error("Unknown guide operator");
  });
}

const checks = await Bun.stdin.json();
console.log(JSON.stringify(checks.map(([text, rule]) => matches(text, rule))));
