import { renderStarterWelcome } from "@lando/container-runtime/http-status-page";

export const nodeWelcomeHelpers = (recipe: "node-postgres" | "mean"): string =>
  String.raw`function acceptsHtml(accept = "") {
  // Commas and semicolons inside quoted parameters aren't separators.
  const ranges = accept.replace(/"(?:[^"\\]|\\.)*"/g, "_");
  if (ranges.includes('"')) return false;
  return ranges.split(",").some(function (range) {
    const [type, ...params] = range.toLowerCase().split(";");
    if (type.trim() !== "text/html") return false;
    return params.every(function (param) {
      const [name, value] = param.split("=");
      if (name.trim() !== "q") return true;
      const weight = Number(value);
      return weight > 0 && weight <= 1;
    });
  });
}

function welcomePage() {
  return ${JSON.stringify(renderStarterWelcome(recipe))};
}
`;
