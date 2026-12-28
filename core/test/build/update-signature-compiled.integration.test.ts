import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const suppliedBinary = process.env.LANDO_TEST_COMPILED_CLI;
const fixture = resolve(import.meta.dirname, "../../../engine/test/update/fixtures/goreleaser/checksums.txt");

// Public test-only key material; never use it in production. Self-signed EC P-256, valid 2025-2040,
// with update.lando.dev as its only identity.
const certificate = `-----BEGIN CERTIFICATE-----
MIIBmDCCAT+gAwIBAgIBAzAKBggqhkjOPQQDAjAbMRkwFwYDVQQDDBB1cGRhdGUu
bGFuZG8uZGV2MB4XDTI1MDEwMTAwMDAwMFoXDTQwMDEwMTAwMDAwMFowGzEZMBcG
A1UEAwwQdXBkYXRlLmxhbmRvLmRldjBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IA
BGCmM5OEiL4dwQ3v0SSXSJcqRk2yk3+ivh9C/FjiZ2yA0WAatSwZHHUt9aP3gnMU
Hw4PR7a4G1n1+oFWspk7Gm+jdDByMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/
BAQDAgKEMBMGA1UdJQQMMAoGCCsGAQUFBwMBMBsGA1UdEQQUMBKCEHVwZGF0ZS5s
YW5kby5kZXYwHQYDVR0OBBYEFCW7NgqbxHQsPX/N7x78QW/BTze3MAoGCCqGSM49
BAMCA0cAMEQCIF63NLt87faYDcQyZ6TiACyB7Zd/UQpH2H97yGqaRLSBAiAavLJo
XkCKvcJ9r0Xy1Kpxlg69Ctx8R3LKp5R6ZoTsmw==
-----END CERTIFICATE-----
`;
const privateKey = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgsW8GkT+7LYQVgZsR
J9CirBwKvUU++Kl/pgt9kLV+NU+hRANCAARgpjOThIi+HcEN79Ekl0iXKkZNspN/
or4fQvxY4mdsgNFgGrUsGRx1LfWj94JzFB8OD0e2uBtZ9fqBVrKZOxpv
-----END PRIVATE KEY-----
`;

interface Tunnel {
  upstream?: Bun.Socket;
}

test.skipIf(suppliedBinary === undefined)(
  "the compiled CLI refuses an update manifest another project's release workflow signed",
  async () => {
    if (suppliedBinary === undefined) throw new Error("Missing compiled CLI");
    const root = await mkdtemp(join(tmpdir(), "lando-update-signature-"));
    using origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: certificate, key: privateKey },
      fetch: ({ url }) =>
        new Response(Bun.file(url.endsWith(".sigstore.json") ? `${fixture}.sigstore.json` : fixture)),
    });
    // Only a proxy can stand in for update.lando.dev without changing the host's name resolution.
    const proxy = Bun.listen<Tunnel>({
      hostname: "127.0.0.1",
      port: 0,
      data: {},
      socket: {
        open(client) {
          client.data = {};
        },
        async data(client, bytes) {
          if (client.data.upstream !== undefined) {
            client.data.upstream.write(bytes);
            return;
          }
          client.data.upstream = await Bun.connect({
            hostname: "127.0.0.1",
            port: origin.port ?? 0,
            socket: {
              data: (_upstream, reply) => void client.write(reply),
              close: () => void client.end(),
            },
          });
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        },
        close(client) {
          client.data.upstream?.end();
        },
      },
    });
    try {
      const authority = join(root, "ca.pem");
      await writeFile(authority, certificate);
      const update = Bun.spawn({
        cmd: [resolve(suppliedBinary), "update", "--channel=stable", "--dry-run", "--format=json"],
        cwd: root,
        env: {
          ...process.env,
          HOME: root,
          NO_PROXY: "",
          no_proxy: "",
          HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
          LANDO_TLS_CA_CERTS: JSON.stringify([authority]),
          LANDO_USER_CACHE_ROOT: join(root, "cache"),
          LANDO_USER_CONF_ROOT: join(root, "conf"),
          LANDO_USER_DATA_ROOT: join(root, "data"),
          LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
        },
        timeout: 30_000,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        update.exited,
        new Response(update.stdout).text(),
        new Response(update.stderr).text(),
      ]);

      expect(exitCode, stdout + stderr).toBe(1);
      expect(JSON.parse(stdout)).toMatchObject({
        error: {
          _tag: "UpdateSignatureVerificationError",
          message: expect.stringContaining("goreleaser/goreleaser"),
        },
      });
    } finally {
      proxy.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);
