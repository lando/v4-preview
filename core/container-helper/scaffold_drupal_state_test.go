package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDrupalScaffoldReplaysUnpromotedJournal(t *testing.T) {
	fixture := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
	fixture.kill(t, "drupal-scaffold", "classified", "11", "web", "--testing=false")
	if code := fixture.run(t, "drupal-scaffold", "11", "docroot", "--testing=false"); code != 0 {
		t.Fatalf("could not replay staging: %s", fixture.stderr.String())
	}
	if !pathExists(filepath.Join(fixture.appRoot, "docroot", "index.php")) || pathExists(filepath.Join(fixture.appRoot, "web")) {
		t.Fatal("replayed scaffold did not use the new webroot")
	}
}

func TestDrupalScaffoldRetiresJournalAfterReceipt(t *testing.T) {
	fixture := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
	fixture.kill(t, "drupal-scaffold", "complete-marker", "11", "web", "--testing=false")
	calls := fixture.calls(t)
	if code := fixture.run(t, "drupal-scaffold", "11", "web", "--testing=false"); code != 0 {
		t.Fatalf("could not resume after receipt publication: %s", fixture.stderr.String())
	}
	if pathExists(filepath.Join(fixture.appRoot, ".lando-drupal-scaffold-manifest")) {
		t.Fatal("successful resume did not retire the journal")
	}
	mustEqualStrings(t, fixture.calls(t), calls)
}

func TestDrupalCmsScaffoldRequiresCompleteMovedSite(t *testing.T) {
	fixture := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "cms"})
	if code := fixture.run(t, "drupal-cms-scaffold", "web", "--testing=false"); code != 0 {
		t.Fatalf("first scaffold failed: %s", fixture.stderr.String())
	}
	calls := fixture.calls(t)
	if code := fixture.run(t, "drupal-cms-scaffold", "public/docroot", "--testing=false"); code == 0 || !strings.Contains(fixture.stderr.String(), "recipe.options.webroot") {
		t.Fatalf("unmoved site was accepted or lacked remediation: %s", fixture.stderr.String())
	}
	parent := filepath.Join(fixture.appRoot, "public")
	if err := os.Mkdir(parent, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(fixture.appRoot, "web"), filepath.Join(parent, "docroot")); err != nil {
		t.Fatal(err)
	}
	if code := fixture.run(t, "drupal-cms-scaffold", "/app/public/docroot", "--testing=false"); code != 0 {
		t.Fatalf("complete moved site was rejected: %s", fixture.stderr.String())
	}
	starter := "recipes/drupal_cms_starter/recipe.yml"
	if err := os.Remove(filepath.Join(fixture.appRoot, starter)); err != nil {
		t.Fatal(err)
	}
	if code := fixture.run(t, "drupal-cms-scaffold", "public/docroot", "--testing=true"); code == 0 || !strings.Contains(fixture.stderr.String(), starter) {
		t.Fatalf("moved site without the starter recipe was accepted: %s", fixture.stderr.String())
	}
	if _, err := os.Lstat(filepath.Join(parent, "docroot", "sites", "simpletest")); !os.IsNotExist(err) {
		t.Fatalf("created test directories before validating CMS outputs: %v", err)
	}
	mustEqualStrings(t, fixture.calls(t), calls)
}

func TestDrupalScaffoldDoesNotChangeExistingDependencies(t *testing.T) {
	fixture := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
	if code := fixture.run(t, "drupal-scaffold", "11", "web", "--testing=false"); code != 0 {
		t.Fatalf("first scaffold failed: %s", fixture.stderr.String())
	}
	calls := fixture.calls(t)
	if code := fixture.run(t, "drupal-scaffold", "10", "web", "--testing=false"); code != 0 ||
		!strings.Contains(fixture.stdout.String(), "lando composer update") ||
		strings.Count(fixture.stdout.String(), "\n") != 1 ||
		strings.Contains(strings.ToLower(fixture.stdout.String()), "test") {
		t.Fatalf("changed major did not report one version-only notice: %s %s", fixture.stdout.String(), fixture.stderr.String())
	}
	mustEqualStrings(t, fixture.calls(t), calls)
}

func TestDrupalScaffoldAdoptsBeforeWebrootValidation(t *testing.T) {
	for _, webroot := range []string{".", "public/site", "absolute"} {
		for _, composer := range []bool{false, true} {
			fixture := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
			writeFakePHP(t, fixture, "8.2")
			configured := webroot
			root := filepath.Join(fixture.appRoot, webroot)
			if webroot == "absolute" {
				root = t.TempDir()
				configured = root
			}
			paths := []string{filepath.Join(fixture.appRoot, "composer.json")}
			if !composer {
				paths = []string{filepath.Join(root, "index.php"), filepath.Join(root, "core", "lib", "Drupal.php")}
			}
			for _, path := range paths {
				if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte("existing\n"), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.Mkdir(filepath.Join(fixture.appRoot, scaffoldLockName), 0o755); err != nil {
				t.Fatal(err)
			}
			if code := fixture.run(t, "drupal-scaffold", "11", configured, "--testing=false"); code != 0 || !strings.Contains(fixture.stdout.String(), "using the existing project") || len(fixture.calls(t)) != 0 {
				t.Fatalf("adoption failed for %q: %s", configured, fixture.stderr.String())
			}
			for _, path := range paths {
				assertFileText(t, path, "existing\n")
			}
		}
	}
}

func TestDrupalScaffoldAdoptsSiteWithEmptyLegacyMarker(t *testing.T) {
	fixture := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
	marker := filepath.Join(fixture.appRoot, ".lando-drupal-scaffold-complete")
	composer := filepath.Join(fixture.appRoot, "composer.json")
	for path, content := range map[string]string{marker: "", composer: "existing\n"} {
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if code := fixture.run(t, "drupal-scaffold", "11", "web", "--testing=false"); code != 0 || !strings.Contains(fixture.stdout.String(), "using the existing project") || len(fixture.calls(t)) != 0 {
		t.Fatalf("legacy marker blocked start: %s", fixture.stderr.String())
	}
	assertFileText(t, marker, "")
	assertFileText(t, composer, "existing\n")
}

func TestDrupalScaffoldRefusesMalformedOrUnreadableState(t *testing.T) {
	for _, name := range []string{".lando-drupal-scaffold-manifest", ".lando-drupal-scaffold-complete"} {
		for _, symlink := range []bool{false, true} {
			fixture := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
			path := filepath.Join(fixture.appRoot, name)
			var err error
			if symlink {
				err = os.Symlink("missing", path)
			} else {
				err = os.WriteFile(path, []byte("{"), 0o644)
			}
			if err != nil {
				t.Fatal(err)
			}
			if code := fixture.run(t, "drupal-scaffold", "11", "nested/web", "--testing=false"); code == 0 || !strings.Contains(fixture.stderr.String(), "scaffold") || strings.Contains(fixture.stderr.String(), "recipe.options.webroot") || len(fixture.calls(t)) != 0 {
				t.Fatalf("bad %s was ignored: %s", name, fixture.stderr.String())
			}
			assertDirectoryNames(t, fixture.appRoot, []string{name})
		}
	}
}

func TestDrupalExistingSitePHPUnitRemediation(t *testing.T) {
	const install = "lando composer install"
	const require = "lando composer require --dev drupal/core-dev -W"
	for _, tc := range []struct {
		name, manifest, command string
		autoload                bool
	}{
		{"installed without core-dev", `{}`, require, true},
		{"installed with core-dev in require", `{"require":{"drupal/core-dev":"^11"}}`, install, true},
		{"clone with core-dev in require-dev", `{"require-dev":{"drupal/core-dev":"^11"}}`, install, false},
		{"clone without core-dev", `{}`, "", false},
		{"invalid manifest with autoload", `{`, "", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newScaffoldFixture(t, nil)
			writeDrupalComposerManifest(t, f, tc.manifest)
			if tc.autoload {
				seedExistingDrupalOutput(t, filepath.Join(f.appRoot, "vendor", "autoload.php"))
			}
			if f.run(t, "drupal-scaffold", "11", "web", "--testing=true") != 0 {
				t.Fatalf("existing checkout could not start: %s", f.stderr.String())
			}
			output := f.stdout.String() + f.stderr.String()
			if tc.command == "" {
				if strings.Contains(strings.ToLower(output), "phpunit") || strings.Contains(output, "lando composer") {
					t.Errorf("unexpected dependency advice: %q", output)
				}
			} else if strings.Count(output, tc.command) != 1 ||
				(tc.command == install && strings.Contains(output, require)) ||
				(tc.command == require && strings.Contains(output, install)) {
				t.Errorf("want one %q and no competing command, got %q", tc.command, output)
			}
			assertFileText(t, filepath.Join(f.appRoot, "composer.json"), tc.manifest)
			mustEqualStrings(t, f.calls(t), nil)
		})
	}
}

func TestDrupalScaffoldChownFailure(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("chown is only used when the scaffold runs as root")
	}
	for _, origin := range []string{"existing", "fresh"} {
		t.Run(origin, func(t *testing.T) {
			f := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
			if origin == "existing" {
				if f.run(t, "drupal-scaffold", "11", "web", "--testing=false") != 0 {
					t.Fatalf("first scaffold failed: %s", f.stderr.String())
				}
			} else {
				composer := filepath.Join(f.binDir, "composer")
				if err := os.Rename(composer, composer+"-real"); err != nil {
					t.Fatal(err)
				}
				writeFakeExecutable(t, composer, `#!/bin/sh
"$0-real" "$@" || exit $?
case "$1:$2" in
  --working-dir=*:update)
    bin=${1#--working-dir=}/vendor/bin/phpunit
    printf '#!/bin/sh\n' > "$bin" && chmod +x "$bin"
    ;;
esac
`)
			}
			fakeDrupalWorker(t, f)
			writeFakeExecutable(t, filepath.Join(f.binDir, "chown"), `#!/bin/sh
case "$4" in
  */browser_output) printf 'mount refused ownership change\n' >&2; exit 1 ;;
esac
`)
			code := f.run(t, "drupal-scaffold", "11", "web", "--testing=true")
			if origin == "fresh" {
				if code == 0 || !strings.Contains(f.stderr.String(), "mount refused ownership change") {
					t.Fatalf("fresh scaffold did not fail on refused chown: %s", f.stderr.String())
				}
				return
			}
			assertDrupalTestWarning(t, f, code, filepath.Join(f.appRoot, "web", "sites", "simpletest", "browser_output"), "mount refused ownership change")
			if !isDirectory(filepath.Join(f.appRoot, "web", "sites", "default", "files", "simpletest")) {
				t.Error("refused chown stopped preparation of independent directories")
			}
		})
	}
}

func assertDrupalTestWarning(t *testing.T, f *scaffoldFixture, code int, path, reason string) {
	t.Helper()
	output := f.stderr.String()
	if code != 0 || strings.Count(output, "\n") != 1 ||
		!strings.Contains(output, path) || !strings.Contains(output, reason) ||
		!strings.Contains(strings.ToLower(output), "browser tests may fail") || !strings.Contains(output, "lando rebuild") {
		t.Errorf("want one nonfatal warning naming %s and %q, got exit %d: %q", path, reason, code, output)
	}
}

func writeDrupalComposerManifest(t *testing.T, f *scaffoldFixture, manifest string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(f.appRoot, "composer.json"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
}
