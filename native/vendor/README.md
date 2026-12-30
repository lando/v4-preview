# llhttp 9.5.0

`llhttp-9.5.0.tar.gz` is the nodejs/llhttp release archive at
https://codeload.github.com/nodejs/llhttp/tar.gz/refs/tags/release/v9.5.0.
SHA-256 `956d68fbe263eecd774aadc4e8880fdb380526f712745ab4ee1402d251a3b362`.

The Provider stager verifies the archive and extracts the three generated C
sources, public header, and upstream `LICENSE-MIT`. All targets share the
HTTP parser and ship that notice unaltered. The standalone curl provider remains available
in its own workspace.

# Mbed TLS 4.1.2 LTS

`mbedtls-4.1.2.tar.bz2` is the upstream [release archive](https://github.com/Mbed-TLS/mbedtls/releases/download/mbedtls-4.1.2/mbedtls-4.1.2.tar.bz2),
including TF-PSA-Crypto. GitHub release asset SHA-256:
`392215e5e4846df04e2f4c4516079303bd73edde837d8f3e68fb4d4d7ddf0126`.
Use the Apache-2.0 license option for both. Track the
[security advisories](https://mbed-tls.readthedocs.io/en/latest/security-advisories/)
and verify the release digest and build inputs again at every upgrade.
