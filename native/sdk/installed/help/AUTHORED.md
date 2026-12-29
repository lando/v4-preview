# Package-authored command help V1

One inert document describes one canonical command. The SDK consumes bytes
supplied by a host. It has no file convention, path lookup, implementation,
plugin imports, environment access or execution interface. The separate
fixture host reads only this document on stdin. It embeds synthetic sources
and pins for its tests. The shipping package still has zero capabilities.

## Host contract

1. Obtain complete observations and host spelling and disable policy.
   Reserve core commands, topics and effective spellings in `occupied`.
   Keep the digest from `discover_for_completion(1, sources, occupied, disabled)`.
2. Separately supply a reviewed `PagePin`. It contains the canonical `id`,
   `observation` digest, exact package.json `manifest` SHA-256, exact document
   `content` SHA-256 and `public_text`. Digests are lowercase hex. Approve
   every displayed identifier, alias, option, summary and description as
   public text. The immutable review record must come from outside the
   package. Computing fresh pins from arbitrary incoming data defeats the
   check. Hashes do not provide consent, freshness or authenticity.
3. Call `sdk.decode_page(sources, occupied, disabled, pin, wire)`. It repeats
   selection, requires a visible matching command and takes provenance only
   from that selection. Every failure is a data-free `DiscoveryError`.
4. `sdk.page_inputs(page)` returns detached typed fields, flag defaults and
   the ordered normalized alias claims from discovery. Aliases must match
   exactly and cannot collide with known command or alias spellings. They
   confer no resolution rights. `sdk.page_help(page, host_version, json)`
   renders canonical Linux x64 help for the opaque page. The host supplies
   a public version string. Input metadata and machine help always say
   `discovered`. No implementation has been validated or authorized.

## Wire format

Use compact JSON in this exact field order, without escapes or trailing
bytes. This example matches the synthetic manifest used by `authored.py`.

```json
{"api":1,"id":"fx:dump","owner":"@example/fx","version":"1.0.0","manifest":"180c799ec05b476423770e439a91b4171e3cc7ddc300e28fcc07e75bbb49a2e8","summary":"Run fx:dump.","aliases":["dump","fx:export"],"flags":[],"args":[],"defaults":[]}
```

The document limit is 16,384 bytes with at most four nested containers.
Use at most 32 flags, eight positional arguments and 16 options per field.
All parameter keys are explicit and ordered as in this example.

```json
{"name":"mode","kind":"string","description":"Mode.","options":["short","long"],"required":false,"multiple":false,"stdio":""}
```

Names and option values are lowercase SDK tokens up to 32 bytes. Names
must be unique across flags and arguments. Required arguments come first.
V1 supports string arguments and boolean, string or integer flags. Only
strings have options. Defaults such as `{"name":"mode","value":"short"}`
are unique per optional flag. Values are booleans, integers from zero
through 2147483647 or a listed string choice. Multiple values, stdio,
sensitive inputs, executable defaults, policy claims and runtime status
are unavailable. Use only public prose of up to 160 ASCII characters
with letters, digits, spaces, commas, periods, hyphens and colons.
The host approval list is bounded to 768 entries of 160 bytes each.
Lexical filters are additional checks. They cannot classify secrets.

## Offline test

From native/sdk, run `bash check.sh` and
`python3 -B installed/help/authored.py /path/to/compiled/oracle`.
The normal comparison driver also invokes this test with its temporary
renderer. The oracle receives independent, already resolved rows using
the reference option and integer conventions. It does not import a plugin.
The JSON comparison verifies each status before accounting for that
single difference. The alias checks are SDK checks only. No disk reader,
installed CLI gate or non-Linux platform is exercised by this test.
