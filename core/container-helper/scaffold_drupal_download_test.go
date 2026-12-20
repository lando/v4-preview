package main

import (
	"path/filepath"
	"strings"
	"testing"
)

// Interpose only the download. The normal fake records every subsequent
// Composer invocation, including user hooks.
func simulateDrupalDownload(t *testing.T, f *scaffoldFixture, failure string) {
	t.Helper()
	f.env["DOWNLOAD_FAILURE"] = failure
	writeFakeExecutable(t, filepath.Join(f.binDir, "composer"), `#!/bin/sh
if [ "$1" = create-project ]; then
  echo download >> "$LANDO_TEST_COMPOSER_LOG"
  if [ ! -f "$LANDO_TEST_COMPOSER_LOG.once" ] || [ "$DOWNLOAD_FAILURE" != timeout ]; then
    touch "$LANDO_TEST_COMPOSER_LOG.once"
    for arg in "$@"; do
      case "$arg" in /*) touch "$arg/partial";; esac
    done
    case "$DOWNLOAD_FAILURE" in
      tls) echo 'curl error 60 while downloading https://api.github.com/repos/drupal/recommended-project/zipball/rev: SSL certificate problem: hostname mismatch' >&2;;
      *) echo 'curl error 28 while downloading https://api.github.com/repos/drupal/recommended-project/zipball/0123456789abcdef0123456789abcdef01234567: Operation timed out after 5000 milliseconds with 0 bytes received' >&2;;
    esac
    exit 1
  fi
fi
exec "$LANDO_TEST_FAKE_BINARY" -test.run=^TestFakeComposerProcess$ -- "$@"
`)
}

func TestDrupalDownloadRetry(t *testing.T) {
	f := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
	simulateDrupalDownload(t, f, "timeout")
	if code := f.run(t, "drupal-scaffold", "11", "web", "--testing=false"); code != 0 {
		t.Fatalf("exit %d: %s", code, f.stderr.String())
	}
	calls := strings.Join(f.calls(t), "\n")
	if strings.Count(calls, "download") != 2 || strings.Count(calls, "run-script post-create-project-cmd") != 1 || pathExists(filepath.Join(f.appRoot, "partial")) {
		t.Fatalf("partial project or replayed hooks: %s", calls)
	}
}

func TestDrupalContribDownloadFailure(t *testing.T) {
	for _, failure := range []string{"tls", "persistent"} {
		t.Run(failure, func(t *testing.T) {
			f := newContribFixture(t)
			contribTestMount(t, f, "module", "example", "type: module\n")
			simulateDrupalDownload(t, f, failure)
			code := f.run(t, contribSyncCommand, "module", "example", "11")
			attempts := 1
			if failure == "persistent" {
				attempts = 2
			}
			if code != 1 || len(f.calls(t)) != attempts || !strings.Contains(f.stderr.String(), "Composer create-project failed") || !strings.Contains(f.stderr.String(), "api.github.com") {
				t.Fatalf("exit %d: %v %s", code, f.calls(t), f.stderr.String())
			}
			assertDirectoryNames(t, f.appRoot, []string{"web"})
		})
	}
}

func TestDrupalDownloadClassification(t *testing.T) {
	const dist = "https://api.github.com/repos/drupal/recommended-project/zipball/0123456789abcdef0123456789abcdef01234567"
	const timeout = "curl error 28 while downloading " + dist + ": Operation timed out after 5000 milliseconds with 0 bytes received\n"
	for name, text := range map[string]string{
		"dns":     "curl error 6 while downloading " + dist + ": Could not resolve host: api.github.com\n",
		"connect": "curl error 7 while downloading " + dist + ": Failed to connect to api.github.com port 443 after 20 ms: Couldn't connect to server\n",
		"wrapped": "Installing drupal/recommended-project (11.4.0)\n  - Downloading drupal/recommended-project (11.4.0)\n    Failed to download drupal/recommended-project from dist: " + timeout + "\nIn CurlDownloader.php line 382:\n" + strings.Replace(timeout, "zipball", "zipb\n  all", 1),
	} {
		if !transientDrupalDist(text) {
			t.Errorf("rejected %s", name)
		}
	}
	for name, text := range map[string]string{
		"integrity":    timeout + "The checksum verification of the file failed\n",
		"certificate":  "curl error 60 while downloading " + dist + ": certificate problem\n" + timeout,
		"TLS":          timeout + "SSL connection failed\n",
		"other error":  "Permission denied\n" + timeout,
		"wrong target": strings.Replace(timeout, "recommended-project", "core", 1),
		"wrong cause":  strings.Replace(timeout, "Operation timed out", "Signature rejected", 1),
		"query":        strings.Replace(timeout, dist, dist+"?token=private-value", 1),
		"mixed":        timeout + "curl error 7 while downloading https://other.example/fixture\n",
		"incomplete":   strings.TrimSuffix(timeout, "\n"),
		"truncated":    timeout + strings.Repeat(" ", 64<<10),
	} {
		t.Run(name, func(t *testing.T) {
			var diagnostic composerDiagnostic
			diagnostic.Write([]byte(text[:20]))
			diagnostic.Write([]byte(text[20:]))
			summary, retry := diagnostic.downloadFailure()
			if retry || strings.Contains(summary, "private-value") {
				t.Fatalf("retry=%v summary=%q", retry, summary)
			}
		})
	}
}
