import { expect, test } from "bun:test";
import {
  PATTERN_CLASSES,
  createRedactor,
  isSecretEnvName,
  isSecretFieldName,
  isSecretInputName,
  isSecretStructuralName,
  nameSegments,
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
  ["NEXT_PUBLIC_API_TOKEN", ["next", "public", "api", "token"]],
  ["stripePublishableKey", ["stripe", "publishable", "key"]],
  ["KCBootstrapAdmin", ["kc", "bootstrap", "admin"]],
  ["mongo.initdb-root", ["mongo", "initdb", "root"]],
] as const)("splits %s into name segments", (name, expected) => {
  expect(nameSegments(name)).toEqual([...expected]);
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

test("field recognition keeps broad substring matching for strong words", () => {
  const old = /password|passwd|secret|token|credential|bearer|apikey|^auth(?:token|orization)?$/iu;
  const corpus = [
    ...oldParts.filter((name) => name !== "authkey" && name !== "authkeys"),
    "auth",
    "authorization",
    "authToken",
    "tokenFile",
    "defaultSecretStore",
    "stripeSecretKey",
    "key",
    "certs.key",
    "notauthorization",
  ].flatMap((name) => [name, name.toUpperCase(), `prefix${name}Suffix`]);
  for (const name of corpus) {
    const secret = old.test(name);
    expect(isSecretFieldName(name), name).toBe(secret);
    expect(createRedactor("secrets").redactValue({ [name]: "canary" })).toEqual({
      [name]: secret ? "[redacted]" : "canary",
    });
  }
});

test("the catalog recognizes the same field names and covers every structural name", () => {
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
      `db${word[0]?.toUpperCase()}${word.slice(1)}${last[0]?.toUpperCase()}${last.slice(1)}`,
      `DB${word[0]?.toUpperCase()}${word.slice(1)}_${last}`,
      `db${word}_${last}`,
      `${word.slice(0, 1)}${word.slice(1).toUpperCase()}_${last}`,
    ]),
  );
  // When / Then the colon grammar's vocabulary never exceeds the broad one.
  expect(names.filter((name) => isSecretStructuralName(name) && !isSecretFieldName(name))).toEqual([]);
  expect(names.filter((name) => PATTERN_CLASSES.secretKeyedField?.pattern.test(name))).toEqual(
    names.filter(isSecretFieldName),
  );
});

test.each([
  "private_key",
  "PRIVATE_KEY",
  "privateKey",
  "PrivateKey",
  "access-key",
  "signing-keys",
  "signing.keys",
  "master_key",
  "auth_key",
  "api-key",
  "api_key",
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
  "oauth_key",
  "oauthKey",
  "unauth_key",
  "accesskey",
  "oauthkey",
  "capi_key",
  "grandmaster_key",
])("keeps key-shaped field %s readable", (name) => {
  expect(isSecretFieldName(name)).toBe(false);
  expect(isSecretStructuralName(name)).toBe(false);
  expect(PATTERN_CLASSES.secretKeyedField?.pattern.test(name)).toBe(false);
  expect(createRedactor("secrets").redactValue({ [name]: "canary" })).toEqual({ [name]: "canary" });
});

test.each([
  ["authkey", true],
  ["AUTHKEY", true],
  ["TAILSCALE_AUTHKEY", true],
  ["TS_AUTHKEY", true],
  ["vpnAuthkeys", true],
  ["api-key-file", false],
  ["api_keyboard", false],
  ["api_key_prod", false],
  ["STRIPE_API_KEY_LIVE", false],
  ["OPENAI_API_KEY_2", false],
  ["apiKeyValue", false],
  ["API_KEY_BACKUP", false],
  ...["privatekey", "encryptionkey", "masterkey", "signingkey"].flatMap((word) =>
    [word, `${word}s`].flatMap((name) =>
      [name, name.toUpperCase(), `prefix_${name}`, `PREFIX_${name.toUpperCase()}`].map(
        (spelling) => [spelling, false] as const,
      ),
    ),
  ),
] as const)("keeps masking the established credential field %s", (name, structural) => {
  const redactor = createRedactor("secrets");
  expect(PATTERN_CLASSES.secretKeyedField?.pattern.test(name)).toBe(true);
  expect(redactor.redactString(`${name}=abc`)).toBe(`${name}=[redacted]`);
  expect(redactor.redactString(`${name}: abc`)).toBe(`${name}: ${structural ? "[redacted]" : "abc"}`);
  expect(redactor.redactString(`{"${name}":"abc"}`)).toBe(`{"${name}":"[redacted]"}`);
  expect(redactor.redactValue({ [name]: "abc" })).toEqual({ [name]: "[redacted]" });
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
  expect(createRedactor("transcript").redactString("capi_key=public-metadata")).toBe(
    "capi_key=public-metadata",
  );
});

test.each([
  ...["max", "min", "total", "num", "prompt", "completion", "input", "output", "context", "cached"],
  ...["reasoning", "used", "remaining", "budget", "limit", "max-completion", "max-new"],
])("an input named %s-tokens is a count", (word) => {
  expect(isSecretInputName(`${word}-tokens`)).toBe(false);
  expect(isSecretInputName(`${word}_tokens`.toUpperCase())).toBe(false);
});

test.each(["token-count", "tokens-used", "token-limit", "tokenBudget", "TOKENS_REMAINING", "maxTokens"])(
  "an input named %s is a count",
  (name) => expect(isSecretInputName(name)).toBe(false),
);

test.each([
  ...["tokens", "token", "max-token", "github-tokens", "refresh-tokens", "session-tokens", "NPM_TOKENS"],
  ...["new-tokens", "climax-tokens", "max-github-tokens", "max-password", "LANDO_SECRET_MAX_TOKENS"],
])("an input named %s is a secret", (name) => expect(isSecretInputName(name)).toBe(true));
