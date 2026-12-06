import { expect, test } from "bun:test";
import {
  createRedactor,
  hasPublicNameSegment,
  isSecretEnvName,
  isSecretFieldName,
  isSecretStructuralName,
} from "@lando/sdk/secrets";

const oldParts = [
  "apikey",
  "apikeys",
  "authkey",
  "authkeys",
  "authtoken",
  "authtokens",
  "credential",
  "credentials",
  "key",
  "keys",
  "pass",
  "passwd",
  "passwds",
  "password",
  "passwords",
  "secret",
  "secrets",
  "token",
  "tokens",
] as const;

test("env recognition preserves the old segment algorithm across a spelling corpus", () => {
  const corpus = oldParts.flatMap((part) =>
    [
      part,
      part.toUpperCase(),
      [...part].map((letter, index) => (index % 2 ? letter.toUpperCase() : letter)).join(""),
    ].flatMap((spelling) => [
      spelling,
      `DB_${spelling}`,
      `com.example.${spelling}.value`,
      `db-${spelling}-value`,
    ]),
  );
  corpus.push("REDISCLI_AUTH");
  for (const name of corpus) {
    expect(isSecretEnvName(name)).toBe(true);
  }
});

test.each([
  "dbPassword",
  "stripeSecretKey",
  "APIToken",
  "AUTHTOKEN",
  "REDISCLI_AUTH",
  "AUTHKEY",
  "AUTHKEYS",
  "APIKEYS",
  "CREDENTIALS",
  "PASSWORDS",
  "SECRETS",
  "TOKENS",
  "pass",
  "keys",
])("recognizes secret env name %s", (name) => expect(isSecretEnvName(name)).toBe(true));
// Concatenated names are not guessed: GitHub's Windows images export PGPASSWORD=root, which would mask "root" everywhere.
test.each([
  "TOKENIZERS_PARALLELISM",
  "MONKEY",
  "KEYBOARD",
  "COMPASS",
  "TEAM",
  "API_ENDPOINT",
  "PGPASSWORD",
  "DBPASSWORD",
  "MYSQL_PWD",
])("rejects ordinary env name %s", (name) => expect(isSecretEnvName(name)).toBe(false));
test.each([
  "rootPassword",
  "apiToken",
  "clientSecret",
  "credentials",
  "authToken",
  "apiKey",
  "api-key",
  "stripeSecretKey",
  "secretAccessKey",
  "privateKey",
  "signingKeys",
  // Acronym camel transitions the recognizer splits with ([A-Z]+)([A-Z][a-z]).
  "APIPassword",
  "APIKey",
  "APIKeys",
  "DBPassword",
  "AUTHToken",
])("recognizes structural name %s", (name) => expect(isSecretStructuralName(name)).toBe(true));
test.each([
  ["NEXT_PUBLIC_API_TOKEN", true],
  ["VITE_PUBLIC_API_TOKEN", true],
  ["STRIPE_PUBLISHABLE_TOKEN", true],
  ["STRIPE_PUBLISHABLE_KEY", true],
  ["NUXT_PUBLIC_API_SECRET", true],
  ["STRIPE_SECRET_KEY", false],
  ["GITHUB_TOKEN", false],
] as const)("public name segment for %s is %s", (name, expected) => {
  expect(hasPublicNameSegment(name)).toBe(expected);
});

test.each([
  "defaultSecretStore",
  "tokenFile",
  "cacheKey",
  "buildKey",
  "key",
  "certs.key",
  "keys",
  "pass",
  "TOKENIZERS_PARALLELISM",
  "sshKey",
  "storageKeys",
  "PGPASSWORD",
  "APITokenizer",
  "APIKeyFile",
])("rejects structural metadata %s", (name) => expect(isSecretStructuralName(name)).toBe(false));

test("field recognition keeps the broad original pattern and adds qualified key names", () => {
  const old =
    /password|passwd|secret|token|credential|bearer|apikey|api[_-]?key|^authorization$|^auth(?:token|orization)?$/iu;
  // `authkey` is a qualified key the original pattern missed; it is also a structural name.
  const qualifiedKeys = new Set(["authkey", "authkeys", "AUTHKEY", "AUTHKEYS"]);
  const corpus = [
    ...oldParts,
    "auth",
    "authorization",
    "authToken",
    "api-key",
    "api_key",
    "tokenFile",
    "defaultSecretStore",
    "stripeSecretKey",
    "key",
    "certs.key",
    "AUTHKEY",
    "notauthorization",
  ].flatMap((name) => [name, name.toUpperCase(), `prefix${name}Suffix`]);
  for (const name of corpus) {
    const secret = old.test(name) || qualifiedKeys.has(name);
    expect(isSecretFieldName(name), name).toBe(secret);
    expect(createRedactor("secrets").redactValue({ [name]: "canary" })).toEqual({
      [name]: secret ? "[redacted]" : "canary",
    });
  }
});

test("every structural name is also a field name", () => {
  // Given qualified and unqualified `key` names in every spelling the recognizers split.
  const words = ["api", "auth", "secret", "private", "access", "signing", "encryption", "master"];
  const others = ["public", "primary", "cache", "ssh", "storage", "build", "db", "authorized"];
  const names = [...words, ...others].flatMap((word) =>
    ["key", "keys", "token", "password"].flatMap((last) => [
      `${word}_${last}`,
      `${word}-${last}`,
      `${word}.${last}`,
      `${word}${last[0]?.toUpperCase()}${last.slice(1)}`,
      `${word.toUpperCase()}_${last.toUpperCase()}`,
      `${word.toUpperCase()}${last[0]?.toUpperCase()}${last.slice(1)}`,
    ]),
  );
  // When / Then the colon grammar's vocabulary never exceeds the broad one.
  expect(names.filter((name) => isSecretStructuralName(name) && !isSecretFieldName(name))).toEqual([]);
});

test.each([
  "private_key",
  "PRIVATE_KEY",
  "privateKey",
  "PrivateKey",
  "access-key",
  "signing.keys",
  "master_key",
  "auth_key",
  "api.key",
  "encryptionKeys",
  "gcp.private_key",
])("masks qualified key field %s", (name) => {
  expect(isSecretFieldName(name)).toBe(true);
  expect(createRedactor("secrets").redactValue({ [name]: "canary" })).toEqual({ [name]: "[redacted]" });
});

test.each([
  "public_key",
  "publicKey",
  "key_id",
  "private_key_id",
  "access_key_id",
  "privateKeyFile",
  "cache_key",
  "cacheKey",
  "primary_key",
  "sshKey",
  "authorized_keys",
  "keyboard",
  "monkey",
])("keeps key-shaped field %s readable", (name) => {
  expect(isSecretFieldName(name)).toBe(false);
  expect(createRedactor("secrets").redactValue({ [name]: "canary" })).toEqual({ [name]: "canary" });
});

test.each([
  ['PASSWORD="private tail"', "PASSWORD=[redacted]"],
  ["PASSWORD='x y'", "PASSWORD=[redacted]"],
  [String.raw`sh -c "echo PASSWORD=\"private tail\" >&2"`, String.raw`sh -c "echo PASSWORD=[redacted] >&2"`],
  [
    String.raw`{"command":"echo PASSWORD=\\\"private tail\\\" >&2"}`,
    String.raw`{"command":"echo PASSWORD=[redacted] >&2"}`,
  ],
  ['PASSWORD="[redacted]"', "PASSWORD=[redacted]"],
  ["WRAP=PASSWORD=x", "WRAP=PASSWORD=[redacted]"],
  ["?next=https://x/?token=y", "?next=https://x/?token=[redacted]"],
  ["PASSWORD=[redacted]tail", "PASSWORD=[redacted]"],
])("masks %s without consuming an enclosing ordinary key", (input, expected) => {
  const redactor = createRedactor("secrets");
  const output = redactor.redactString(input);
  expect(output).toBe(expected);
  expect(redactor.redactString(output)).toBe(expected);
  expect(redactor.redactStringBounded?.(input, 4096)).toBe(expected);
});

test("transcript masks nested query secrets and its distinct command grammar", () => {
  const query = "?next=https://x/?token=y&sig=z";
  expect(createRedactor("transcript").redactString(query)).toBe(
    "?next=https://x/?token=[redacted]&sig=[redacted]",
  );
  expect(
    createRedactor("transcript").redactString('password = "private tail" token \'x y\' -t "short value"'),
  ).toBe("password=[redacted] token [redacted] -t [redacted]");
});
