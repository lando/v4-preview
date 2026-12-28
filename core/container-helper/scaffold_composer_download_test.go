package main

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// Composer 2.10's own report of a download GitHub refused, wrapped where its
// output is 80 columns wide.
const composerRateLimited = `
In CurlDownloader.php line 686:

  The "https://codeload.github.com/phpstan/phpstan/legacy.zip/bbf7021779e4d87
  8e07921175373886dc8464944" file could not be downloaded (HTTP/2 4
  29 )


install [--prefer-source] [--prefer-dist] [--dry-run] [--dev] [--no-dev]
`

type composerFailure struct {
	step    string
	times   string
	status  string
	message string
}

// failComposer interposes the failure in front of the fixture's fake Composer
// and records the waits between tries.
func failComposer(t *testing.T, f *scaffoldFixture, failure composerFailure) *[]time.Duration {
	t.Helper()
	composer := filepath.Join(f.binDir, "composer")
	fake, err := os.ReadFile(composer)
	if err != nil {
		t.Fatal(err)
	}
	f.env["FAIL_STEP"], f.env["FAIL_TIMES"] = failure.step, failure.times
	f.env["FAIL_STATUS"], f.env["FAIL_MESSAGE"] = failure.status, failure.message
	writeFakeExecutable(t, composer, `#!/bin/sh
case "$1" in --working-dir=*) step="$2";; *) step="$1";; esac
if [ "$step" = "$FAIL_STEP" ]; then
  echo "$*" >> "$LANDO_TEST_COMPOSER_LOG.tries"
  if [ "$(wc -l < "$LANDO_TEST_COMPOSER_LOG.tries")" -le "$FAIL_TIMES" ]; then
    if [ "$step" = create-project ]; then
      for arg in "$@"; do case "$arg" in /*) [ -z "$(ls -A "$arg")" ] || exit 1; touch "$arg/partial";; esac; done
    fi
    printf '%s\n' "$FAIL_MESSAGE" >&2
    exit "$FAIL_STATUS"
  fi
fi
`+strings.TrimPrefix(string(fake), "#!/bin/sh\n"))
	waits := &[]time.Duration{}
	composerDownloadSleep = func(wait time.Duration) { *waits = append(*waits, wait) }
	t.Cleanup(func() { composerDownloadSleep = time.Sleep })
	return waits
}

// composerTries returns the arguments of each try of the failing command.
func (f *scaffoldFixture) composerTries(t *testing.T) []string {
	t.Helper()
	tries, err := os.ReadFile(f.logPath + ".tries")
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimSpace(string(tries)), "\n")
}

func drupalFixture(t *testing.T) *scaffoldFixture {
	t.Helper()
	return newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
}

func TestComposerDownloadRetry(t *testing.T) {
	cms := func(t *testing.T) *scaffoldFixture {
		return newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "cms"})
	}
	project := func(t *testing.T) *scaffoldFixture { return newScaffoldFixture(t, nil) }
	contrib := func(t *testing.T) *scaffoldFixture {
		f := newContribFixture(t)
		contribTestMount(t, f, "module", "example", "type: module\n")
		return f
	}
	plugin := func(t *testing.T) *scaffoldFixture {
		f := newWordpressPluginFixture(t)
		mount := wordpressPluginTestMount(t, f, "plugin", "example", "example.php", "<?php\n/* Plugin Name: Example */\n")
		writeContribTestFile(t, filepath.Join(mount, "composer.json"), "{}\n")
		return f
	}
	for _, tc := range []struct {
		command string
		args    []string
		fixture func(*testing.T) *scaffoldFixture
		steps   []string
	}{
		{"drupal-scaffold", []string{"11", "web", "--testing=false"}, drupalFixture, []string{"create-project", "update"}},
		{"drupal-cms-scaffold", []string{"web", "--testing=false"}, cms, []string{"create-project", "update", "audit", "install"}},
		{"create-project", []string{"acme/project"}, project, []string{"create-project", "install"}},
		{contribSyncCommand, []string{"module", "example", "11"}, contrib, []string{"create-project", "update", "install"}},
		{wordpressPluginSyncCommand, []string{"plugin", "example", "latest"}, plugin, []string{"install"}},
	} {
		for _, step := range tc.steps {
			t.Run(tc.command+" "+step, func(t *testing.T) {
				f := tc.fixture(t)
				waits := failComposer(t, f, composerFailure{step, "2", "100", composerRateLimited})
				if code := f.run(t, tc.command, tc.args...); code != 0 {
					t.Fatalf("exit %d: %s", code, f.stderr.String())
				}
				if !slices.Equal(*waits, []time.Duration{5 * time.Second, 20 * time.Second}) {
					t.Fatalf("waits = %v", *waits)
				}
				if output := f.stderr.String(); !strings.Contains(output, "HTTP/2 4") ||
					!strings.Contains(output, "Trying again in 20 seconds (retry 2 of 3).") {
					t.Fatalf("a retry hid its cause or its wait: %s", output)
				}
				if pathExists(filepath.Join(f.appRoot, "partial")) {
					t.Fatal("a failed try left files in the project")
				}
				if hooks := strings.Count(strings.Join(f.calls(t), "\n"), "run-script post-create-project-cmd"); hooks > 1 {
					t.Fatalf("the project hook ran %d times", hooks)
				}
			})
		}
	}
}

func TestComposerDownloadGivesUp(t *testing.T) {
	project := newScaffoldFixture(t, nil)
	failComposer(t, project, composerFailure{"install", "9", "100", composerRateLimited})
	if code := project.run(t, "create-project", "acme/project"); code != 1 ||
		!strings.Contains(project.stderr.String(), "could not install dependencies: a download still failed after 4 tries: exit status 100. Resolve") {
		t.Fatalf("exit %d: %s", code, project.stderr.String())
	}

	f := drupalFixture(t)
	waits := failComposer(t, f, composerFailure{"update", "9", "100", composerRateLimited})
	code := f.run(t, "drupal-scaffold", "11", "web", "--testing=false")
	if code != 1 || len(f.composerTries(t)) != 4 || !slices.Equal(*waits, []time.Duration{5 * time.Second, 20 * time.Second, time.Minute}) {
		t.Fatalf("exit %d after %d tries, waits %v", code, len(f.composerTries(t)), *waits)
	}
	if !strings.Contains(f.stderr.String(), "could not install dependencies: a download still failed after 4 tries: exit status 100") {
		t.Fatalf("missing the final failure: %s", f.stderr.String())
	}
	f.assertNoScaffoldState(t)
}

func TestComposerFailureNotRetried(t *testing.T) {
	report := func(message string) string { return "\nIn CurlDownloader.php line 686:\n\n  " + message + "\n\n" }
	for name, failure := range map[string]composerFailure{
		"missing file":   {"update", "1", "100", report("The \"https://example.test/a.zip\" file could not be downloaded (HTTP  \n  /1.1 404 Not Found)")},
		"missing http2":  {"update", "1", "100", report("The \"https://example.test/a.zip\" file could not be downloaded (HTTP/2 40\n  4 )")},
		"no credentials": {"update", "1", "100", report("The 'https://example.test/a.zip' URL required authentication (HTTP 401).")},
		"api limit":      {"update", "1", "100", report("Could not authenticate against github.com")},
		"certificate":    {"update", "1", "100", report("curl error 60 while downloading https://example.test/a.zip: SSL certificate problem")},
		"conflict":       {"update", "1", "2", "Your requirements could not be resolved to an installable set of packages."},
		"project hook":   {"run-script", "1", "100", composerRateLimited},
	} {
		t.Run(name, func(t *testing.T) {
			f := drupalFixture(t)
			waits := failComposer(t, f, failure)
			code := f.run(t, "drupal-scaffold", "11", "web", "--testing=false")
			if code != 1 || len(f.composerTries(t)) != 1 || len(*waits) != 0 {
				t.Fatalf("exit %d after %d tries, waits %v: %s", code, len(f.composerTries(t)), *waits, f.stderr.String())
			}
		})
	}
}

// Composer falls back from an archive to a clone. Only the error it exits with
// says whether waiting can help.
func TestComposerRetryJudgesFinalError(t *testing.T) {
	f := drupalFixture(t)
	failComposer(t, f, composerFailure{"update", "1", "100",
		"    Failed to download acme/lib from dist: The \"https://example.test/a.zip\" file could not be downloaded (HTTP/2 404 )\n" + composerRateLimited})
	if code := f.run(t, "drupal-scaffold", "11", "web", "--testing=false"); code != 0 || len(f.composerTries(t)) != 2 {
		t.Fatalf("exit %d after %d tries: %s", code, len(f.composerTries(t)), f.stderr.String())
	}
}

// Someone at a terminal keeps Composer's colors, and a failure that waiting
// cannot fix still ends at once although color codes run through it.
func TestComposerRetryAtTerminal(t *testing.T) {
	f := drupalFixture(t)
	terminal, err := os.OpenFile("/dev/ptmx", os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer terminal.Close()
	f.streams.stderr = terminal
	waits := failComposer(t, f, composerFailure{"create-project", "1", "100",
		"\n\x1b[33mIn CurlDownloader.php line 686:\x1b[39m\n\x1b[37;41m  The \"https://example.test/a.zip\" file could not be downloaded (HTTP  \x1b[39;49m\n" +
			"\x1b[37;41m  /1.1 404 Not Found)  \x1b[39;49m\n"})
	code := f.run(t, "drupal-scaffold", "11", "web", "--testing=false")
	tries := f.composerTries(t)
	if code != 1 || len(tries) != 1 || len(*waits) != 0 || !strings.HasSuffix(tries[0], " --ansi") {
		t.Fatalf("exit %d, tries %q, waits %v", code, tries, *waits)
	}
}

func TestDrupalCmsAuditFollowsComposerAdvisorySwitch(t *testing.T) {
	const advisories = `"advisories":{"drupal/gin":[{"advisoryId":"SA-CONTRIB-2026-219"}]}`
	reports := map[string]string{
		"advisories": `{` + advisories + `,"abandoned":[],"filter":[]}`,
		"malware":    `{` + advisories + `,"abandoned":[],"filter":{"drupal/gin":[{"listName":"malware"}]}}`,
		"abandoned":  `{` + advisories + `,"abandoned":{"drupal/gin":null},"filter":[]}`,
		"no report":  ``,
	}
	for value, off := range map[string]bool{"0": true, "false": true, "off": true, "": false, "1": false} {
		for name, report := range reports {
			t.Run("value "+value+" "+name, func(t *testing.T) {
				f := newScaffoldFixture(t, map[string]string{
					"LANDO_TEST_COMPOSER_RECIPE": "cms",
					"LANDO_TEST_COMPOSER_MODE":   "audit-report",
					"LANDO_TEST_COMPOSER_AUDIT":  report,
				})
				f.env["COMPOSER_POLICY_ADVISORIES_BLOCK"] = value
				code := f.run(t, "drupal-cms-scaffold", "web", "--testing=false")
				if (code == 0) != (off && name == "advisories") {
					t.Fatalf("exit %d: %s", code, f.stderr.String())
				}
			})
		}
	}
}

func TestDrupalCmsAuditFailure(t *testing.T) {
	const outage = "could not reach the security advisory database"
	const failure = "dependency audit failed"
	for _, tc := range []struct {
		name, status, message, diagnosis string
		tries                            int
	}{
		{"Packagist unavailable", "100", "https://packagist.org/api/security-advisories/ (HTTP/2 502)", outage, 4},
		{"Drupal unavailable", "100", "https://packages.drupal.org/8/security-advisories (HTTP/2 502)", outage, 4},
		{"access denied", "100", "The advisory feed could not be downloaded (HTTP/2 403)", failure, 1},
		{"advisory found", "1", "Found 1 security vulnerability advisory affecting 1 package.", failure, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "cms"})
			waits := failComposer(t, f, composerFailure{"audit", "9", tc.status, tc.message})
			code := f.run(t, "drupal-cms-scaffold", "web", "--testing=false")
			if code == 0 || len(f.composerTries(t)) != tc.tries || len(*waits) != tc.tries-1 {
				t.Fatalf("exit %d, waits %v: %s", code, *waits, f.stderr.String())
			}
			output := f.stderr.String()
			if !strings.Contains(output, tc.message) || !strings.Contains(output, tc.diagnosis) ||
				strings.Contains(output, "Retry lando start") != (tc.diagnosis == outage) {
				t.Fatalf("unexpected audit diagnosis: %s", output)
			}
			assertDirectoryNames(t, f.appRoot, nil)
		})
	}
}
