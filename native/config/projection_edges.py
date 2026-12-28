"""Synthetic, inert boundary cases for the projection adapter."""
import json
import shlex

from cases import Case

# Reference outcome, expected native disclosure, authored input.
CRON = [
    ("generic", "suppressed", "@every 0s"),
    ("generic", "suppressed", "@every 01s"),
    ("generic", "suppressed", "@every 1.5s"),
    ("generic", "suppressed", "@every -1s"),
    ("generic", "suppressed", "@every 1"),
    ("generic", "issue", "@every  7s"),
    ("generic", "issue", "@every 11m"),
    ("generic", "issue", "@every 13h"),
    ("generic", "issue", "@every 25h"),
    ("generic", "suppressed", "@every 100ms"),
    ("generic", "suppressed", "@every 1s1ns"),
    ("generic", "suppressed", "@every 1h30m"),
    ("generic", "issue", "@every 59s"),
    ("generic", "issue", "@every 61s"),
    ("generic", "issue", "@every 86399s"),
    ("valid", "validated", "@every 86400s"),
    ("valid", "validated", "@every 60m"),
    ("valid", "validated", "@every 0h20m"),
    ("valid", "validated", "@every 500ms500ms"),
    ("valid", "validated", "@every 1000000μs"),
    ("valid", "validated", "@every 1000000µs"),
    ("generic", "issue", "@every 18446744073709551616s"),
    ("generic", "issue", "@every " + "9" * 320 + "h"),
    ("generic", "issue", "@every " + "9" * 4088 + "s"),
    ("generic", "unknown", "@every " + "9" * 4089 + "s"),
    ("generic", "issue", "@every\t7m"),
    ("generic", "issue", "0 0 1 JAN MON\u0085"),
    ("generic", "issue", "0 0 1 JAN MON\u2028"),
    ("valid", "unknown", "0\u00a00 1 JAN MON"),
    ("generic", "issue", "0 0 * JAN,,FEB MON"),
    ("valid", "validated", "0 0 * jan-mar/2 sun-sat"),
    ("valid", "validated", "0 0 * JAN-MAR/12 0-7/7"),
    ("valid", "validated", "*/59 * * * *"),
    ("generic", "issue", "*/60 * * * *"),
    ("valid", "validated", "00 00 * * *"),
    ("generic", "issue", "1e1 * * * *"),
    ("generic", "issue", "+1 * * * *"),
    ("generic", "issue", "0x1 * * * *"),
    ("generic", "issue", "0 0 1 1 7-0"),
    ("valid", "validated", "0 0 * * 0/7"),
    ("generic", "issue", "1,,2 0 * * *"),
    ("generic", "unknown", "0 0 * * MON–FRI"),
]

GIT = [
    ("generic", "suppressed", ""),
    ("build.git-relative-path", "issue", "."),
    ("build.git-relative-path", "issue", ".."),
    ("build.git-relative-path", "issue", "./"),
    ("build.git-relative-path", "issue", "./repo"),
    ("build.git-relative-path", "issue", "../synthetic_private"),
    ("build.git-relative-path", "issue", "repo.git"),
    ("build.git-relative-path", "issue", "repo with space"),
    ("build.git-relative-path", "issue", "~/src"),
    ("build.git-relative-path", "issue", "repo%zz"),
    ("build.git-relative-path", "issue", "a/b#ref"),
    ("build.git-relative-path", "issue", "a/b?flag"),
    ("build.git-relative-path", "issue", "a@b"),
    ("build.git-relative-path", "issue", "relative\\path"),
    ("build.git-relative-path", "suppressed", "C:repo"),
    ("valid", "validated", "C:/repo"),
    ("valid", "validated", "C:\\repo"),
    ("valid", "validated", "/srv/repo"),
    ("build.git-locator", "suppressed", "//host/repo"),
    ("valid", "unknown", "\\\\host\\share"),
    ("build.git-locator", "unknown", "/\\host/share"),
    ("build.git-locator", "suppressed", " repo"),
    ("build.git-locator", "suppressed", "repo "),
    ("build.git-locator", "suppressed", "git:repo"),
    ("build.git-locator", "unknown", "git+ssh:repo"),
    ("valid", "validated", "odd:repo"),
    ("build.git-locator", "suppressed", "odd://host/path"),
    ("build.git-locator", "suppressed", "ssh:/repo"),
    ("valid", "unknown", "ssh://"),
    ("valid", "unknown", "ssh://example.test:"),
    ("valid", "unknown", "ssh://example.test/repo?"),
    ("build.git-locator", "suppressed", "ssh://example.test/repo#ref"),
    ("valid", "validated", "sample.test:"),
    ("build.git-locator", "suppressed", "sample.test::repo"),
    ("valid", "unknown", "sample.test:dir/@name"),
    ("build.git-locator", "suppressed", "sample.test:repo:tail"),
    ("build.git-credentials", "suppressed", "https://synthetic_private@example.test/repo"),
    ("valid", "validated", "https://example.test/%ZZ"),
    ("build.git-locator", "unknown", "file:///srv/%"),
    ("build.git-locator", "suppressed", "file:relative"),
    ("build.git-locator", "unknown", "a+b:c"),
    ("build.git-relative-path", "unknown", "relative/é"),
    ("build.git-locator", "unknown", "relative\u200bpath"),
    ("build.git-relative-path", "unknown", "r" * 4097),
]

SELECT_DOCUMENT = '''name: demo
x-map:
  "0": zero
  "01": padded
  "a.b": literal
  'a"b': quote
  "é": accent
  "😀": emoji
  "n": null
x-list: [zero, one]
'''

PATHS = [
    ("missing", "missing", "missing"),
    ("missing", "missing", "missing[1].child"),
    ("missing", "missing", "x-list[2]"),
    ("found", "found", "x-list[0]"),
    ("found", "found", "x-list.1"),
    ("missing", "unknown", "x-list.01"),
    ("found", "found", "x-list[01]"),
    ("missing", "unknown", 'x-list["1"]'),
    ("missing", "missing", "x-list[9007199254740991]"),
    ("missing", "unknown", "x-list[9007199254740992]"),
    ("missing", "unknown", "x-list[-1]"),
    ("missing", "unknown", "x-list[+]"),
    ("missing", "unknown", "x-list[1].key"),
    ("found", "found", 'x-map["a.b"]'),
    ("found", "found", 'x-map["a\\"b"]'),
    ("found", "found", 'x-map["é"]'),
    ("found", "found", 'x-map["\\u00e9"]'),
    ("found", "found", 'x-map["\\ud83d\\ude00"]'),
    ("found", "found", 'x-map["n"]'),
    ("found", "found", 'x-map["0"]'),
    ("found", "found", 'x-map["01"]'),
    ("found", "found", "x-map.0"),
    ("found", "found", "x-map.01"),
    ("missing", "unknown", "x-map[0]"),
    ("missing", "missing", 'x-map["absent"]'),
    ("missing", "missing", 'x-map[""]'),
    ("missing", "unknown", "x-list["),
    ("found", "unknown", "x-list.[0]"),
    ("missing", "unknown", "x-map..x"),
    ("missing", "unknown", 'x-map["open]'),
]


def pressure_cases():
    prefix = "name: demo\nservices:\n  app:\n    "
    validate = "app:config:validate --format=json"
    for group, rows, template in [
        ("cron", CRON, "schedule: [{name: demo, every: %s, run: test}]"),
        ("git", GIT, "build: {artifact: {run: test, sources: [{git: %s, path: /srv}]}}"),
    ]:
        for i, (reference, expected, value) in enumerate(rows):
            content = prefix + template % json.dumps(value) + "\n"
            steps = [(validate, int(reference != "valid"))]
            case = Case(f"strict/{group}/{i}", steps, {".lando.yml": content.encode()})
            yield case, reference, expected, None
    for i, line in enumerate([
        'schedule: [{name: demo, run: "echo 😀é", every: "99 * * * *"}]',
        'schedule: [{name: demo, "every": "99 * * * *", run: test}]',
        'schedule:\n      - name: demo\n        run: test\n        every: "99 * * * *"',
        'schedule: [{name: other, every: "@daily", run: test}, {name: demo, every: "99 * * * *", run: test}]',
        'build: {artifact: {run: "echo 😀é", sources: [{path: /srv, git: "../repo"}]}}',
        'build: {artifact: {run: test, sources: [{path: /srv, "git": "../repo"}]}}',
        'build:\n      artifact:\n        run: test\n        sources:\n          - git: "../repo"\n            path: /srv',
    ]):
        content = prefix + line + "\n"
        case = Case(f"strict/location/{i}", [(validate, 1)], {".lando.yml": content.encode()})
        yield case, "generic" if line.startswith("schedule") else "build.git-relative-path", "issue", None
    for i, (reference, expected, path) in enumerate(PATHS):
        command = f"app:config --source raw --path {shlex.quote(path)} --format=json"
        case = Case(f"selector/raw/{i}", [(command, 0)], {".lando.yml": SELECT_DOCUMENT.encode()})
        yield case, reference, expected, path
