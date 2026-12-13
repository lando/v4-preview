export const SERVICE_ENVIRONMENT_SNAPSHOT_TARGET = "/etc/lando-service-environment";
export const SERVICE_ENVIRONMENT_SNAPSHOT_HEADER = "# lando service environment v1";
export const SERVICE_ENVIRONMENT_NAME_START = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_";
export const SERVICE_ENVIRONMENT_NAME_BYTES = `${SERVICE_ENVIRONMENT_NAME_START}0123456789`;
export const SERVICE_ENVIRONMENT_LITERAL_BYTES = `${SERVICE_ENVIRONMENT_NAME_BYTES}./:@%+,=-`;
const literalByte = new RegExp(`^[${SERVICE_ENVIRONMENT_LITERAL_BYTES}]$`, "u");
const environmentName = new RegExp(
  `^[${SERVICE_ENVIRONMENT_NAME_START}][${SERVICE_ENVIRONMENT_NAME_BYTES}]*$`,
  "u",
);
const utf8 = new TextEncoder();

export const encodeServiceEnvironmentSnapshot = (environment: ReadonlyArray<string>): string => {
  const lines = [SERVICE_ENVIRONMENT_SNAPSHOT_HEADER];
  for (const entry of environment) {
    const separator = entry.indexOf("=");
    if (separator < 0) continue;
    const name = entry.slice(0, separator);
    if (!environmentName.test(name)) continue;
    let encoded = "";
    for (const byte of utf8.encode(entry.slice(separator + 1))) {
      const character = String.fromCharCode(byte);
      encoded += literalByte.test(character) ? character : `\\0${byte.toString(8).padStart(3, "0")}`;
    }
    lines.push(`${name}=${encoded}`);
  }
  return `${lines.join("\n")}\n`;
};
