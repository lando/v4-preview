package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDrupalExistingSiteTesting(t *testing.T) {
	for _, recipe := range []struct {
		name    string
		command string
		prefix  []string
	}{
		{"drupal", "drupal-scaffold", []string{"11"}},
		{"cms", "drupal-cms-scaffold", nil},
	} {
		for _, origin := range []string{"scaffolded", "adopted"} {
			t.Run(recipe.name+"/"+origin, func(t *testing.T) {
				f := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": recipe.name})
				webroot := "web"
				if origin == "adopted" {
					webroot = filepath.Join(f.appRoot, "public", "site")
				} else if f.run(t, recipe.command, append(recipe.prefix, webroot, "--testing=false")...) != 0 {
					t.Fatalf("first scaffold failed: %s", f.stderr.String())
				}
				calls := f.calls(t)
				siteRoot := filepath.Join(f.appRoot, webroot)
				if origin == "adopted" {
					siteRoot = webroot
					for _, path := range []string{
						filepath.Join(f.appRoot, "composer.lock"),
						filepath.Join(f.appRoot, "vendor", "bin", "drush"),
						filepath.Join(siteRoot, "index.php"),
						filepath.Join(siteRoot, "core", "lib", "Drupal.php"),
					} {
						seedExistingDrupalOutput(t, path)
					}
					if recipe.name == "cms" {
						seedExistingDrupalOutput(t, filepath.Join(f.appRoot, "recipes", "drupal_cms_starter", "recipe.yml"))
					}
				}
				phpunit := filepath.Join(f.appRoot, "vendor", "bin", "phpunit")
				if err := os.Remove(phpunit); err != nil && !errors.Is(err, os.ErrNotExist) {
					t.Fatal(err)
				}
				seedExistingDrupalOutput(t, filepath.Join(f.appRoot, "vendor", "autoload.php"))
				if origin == "adopted" {
					writeDrupalComposerManifest(t, f, `{}`)
				}
				fakeDrupalWorker(t, f)

				browserOutput := filepath.Join(siteRoot, "sites", "simpletest", "browser_output")
				testFiles := filepath.Join(siteRoot, "sites", "default", "files", "simpletest")
				manifest := filepath.Join(f.appRoot, "composer.json")
				lock := filepath.Join(f.appRoot, "composer.lock")
				drush := filepath.Join(f.appRoot, "vendor", "bin", "drush")
				before := map[string]string{}
				for _, path := range []string{manifest, lock, drush} {
					content, err := os.ReadFile(path)
					if err != nil {
						t.Fatal(err)
					}
					before[path] = string(content)
				}
				const install = "lando composer require --dev drupal/core-dev -W"
				for _, step := range []struct {
					name       string
					hasPHPUnit bool
				}{
					{"enable without phpunit", false},
					{"rerun with phpunit", true},
				} {
					t.Run(step.name, func(t *testing.T) {
						if step.hasPHPUnit {
							writeFakeExecutable(t, phpunit, "#!/bin/sh\n")
							writeFakeExecutable(t, filepath.Join(f.binDir, "chown"), "#!/bin/sh\nprintf 'unexpected chown\\n' >&2\nexit 1\n")
						}
						if f.run(t, recipe.command, append(recipe.prefix, webroot, "--testing=true")...) != 0 {
							t.Fatalf("existing site failed: %s", f.stderr.String())
						}
						output := f.stdout.String() + f.stderr.String()
						if !step.hasPHPUnit {
							if strings.Count(output, install) != 1 {
								t.Errorf("expected one PHPUnit install command, got %q", output)
							}
							for _, path := range []string{browserOutput, testFiles} {
								if !isDirectory(path) {
									t.Errorf("test directory was not prepared: %s", path)
								}
							}
							if isDirectory(browserOutput) {
								if err := os.WriteFile(filepath.Join(browserOutput, "retained.html"), []byte("retained\n"), 0o644); err != nil {
									t.Fatal(err)
								}
							}
						} else {
							if f.stderr.Len() != 0 {
								t.Errorf("rerun attempted to chown worker-writable directories: %s", f.stderr.String())
							}
							for _, word := range []string{"phpunit", "lando composer update"} {
								if strings.Contains(strings.ToLower(output), word) {
									t.Errorf("unexpected testing or version advice: %q", output)
									break
								}
							}
							assertFileText(t, filepath.Join(browserOutput, "retained.html"), "retained\n")
							assertFileText(t, phpunit, "#!/bin/sh\n")
						}
						mustEqualStrings(t, f.calls(t), calls)
						for path, content := range before {
							assertFileText(t, path, content)
						}
					})
				}
			})
		}
	}
}

func TestDrupalExistingSiteDisablesTestingWithoutChangingDependencies(t *testing.T) {
	f := newScaffoldFixture(t, nil)
	for _, path := range []string{"composer.json", "composer.lock", "vendor/bin/drush", "vendor/bin/phpunit", "web/index.php", "web/core/Drupal.php"} {
		seedExistingDrupalOutput(t, filepath.Join(f.appRoot, path))
	}
	writeDrupalTestingReceipt(t, f, true)
	if code := f.run(t, "drupal-scaffold", "11", "web", "--testing=false"); code != 0 {
		t.Fatalf("disabling testing failed: %s", f.stderr.String())
	}
	output := strings.ToLower(f.stdout.String() + f.stderr.String())
	if strings.Contains(output, "phpunit") || strings.Contains(output, "lando composer") {
		t.Errorf("disabling testing gave dependency advice: %q", output)
	}
	assertFileText(t, filepath.Join(f.appRoot, "vendor", "bin", "phpunit"), "existing\n")
	mustEqualStrings(t, f.calls(t), nil)
}

func TestDrupalExistingSiteDoesNotPrepareTestingWithMissingOutputs(t *testing.T) {
	for _, scaffolded := range []bool{false, true} {
		t.Run(fmt.Sprintf("scaffolded=%t", scaffolded), func(t *testing.T) {
			f := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
			if scaffolded {
				if f.run(t, "drupal-scaffold", "11", "web", "--testing=false") != 0 {
					t.Fatalf("first scaffold failed: %s", f.stderr.String())
				}
				if err := os.Remove(filepath.Join(f.appRoot, "composer.lock")); err != nil {
					t.Fatal(err)
				}
			} else {
				for _, path := range []string{"composer.json", "web/index.php", "vendor/bin/drush"} {
					seedExistingDrupalOutput(t, filepath.Join(f.appRoot, path))
				}
			}
			calls := f.calls(t)
			code := f.run(t, "drupal-scaffold", "11", "web", "--testing=true")
			if scaffolded && (code == 0 || !strings.Contains(f.stderr.String(), "composer.lock")) {
				t.Fatalf("missing receipt output was not reported: %s", f.stderr.String())
			}
			if !scaffolded && code != 0 {
				t.Fatalf("incomplete adopted site was refused: %s", f.stderr.String())
			}
			for _, path := range []string{"web/sites/simpletest", "web/sites/default/files/simpletest"} {
				if _, err := os.Lstat(filepath.Join(f.appRoot, path)); !errors.Is(err, os.ErrNotExist) {
					t.Errorf("created %s with missing outputs: %v", path, err)
				}
			}
			mustEqualStrings(t, f.calls(t), calls)
		})
	}
}

func TestDrupalExistingSiteWarnsAboutUnsafeTestPaths(t *testing.T) {
	for _, origin := range []string{"receipt", "adoption"} {
		for _, location := range []string{"files symlink", "outside app", "vendor"} {
			t.Run(origin+"/"+location, func(t *testing.T) {
				f := newScaffoldFixture(t, nil)
				fakeDrupalWorker(t, f)
				webroot := filepath.Join(f.appRoot, "web")
				switch location {
				case "outside app":
					webroot = t.TempDir()
				case "vendor":
					webroot = filepath.Join(f.appRoot, "vendor", "site")
				}
				writeDrupalComposerManifest(t, f, `{}`)
				for _, path := range []string{
					filepath.Join(f.appRoot, "composer.lock"), filepath.Join(f.appRoot, "vendor", "bin", "drush"),
					filepath.Join(webroot, "index.php"), filepath.Join(webroot, "core", "lib", "Drupal.php"),
				} {
					seedExistingDrupalOutput(t, path)
				}
				if origin == "receipt" {
					writeDrupalTestingReceipt(t, f, false)
				}
				var unsafeDir, target, reason string
				switch location {
				case "files symlink":
					target = t.TempDir()
					unsafeDir = filepath.Join(webroot, "sites", "default", "files")
					if err := os.MkdirAll(filepath.Dir(unsafeDir), 0o755); err != nil {
						t.Fatal(err)
					}
					if err := os.Symlink(target, unsafeDir); err != nil {
						t.Fatal(err)
					}
					reason = "not a real directory"
				case "outside app":
					unsafeDir, reason = webroot, "leaves the app root"
				case "vendor":
					unsafeDir, reason = webroot, "vendor"
				}
				code := f.run(t, "drupal-scaffold", "11", webroot, "--testing=true")
				assertDrupalTestWarning(t, f, code, unsafeDir, reason)
				if target == "" {
					if _, err := os.Lstat(filepath.Join(webroot, "sites")); !errors.Is(err, os.ErrNotExist) {
						t.Errorf("prepared test directories in an unsafe webroot: %v", err)
					}
				} else {
					assertDirectoryNames(t, target, nil)
					if !isDirectory(filepath.Join(webroot, "sites", "simpletest", "browser_output")) {
						t.Error("did not prepare browser output beside the unsafe path")
					}
				}
			})
		}
	}
}

func fakeDrupalWorker(t *testing.T, f *scaffoldFixture) {
	t.Helper()
	writeFakeExecutable(t, filepath.Join(f.binDir, "chown"), "#!/bin/sh\nexit 0\n")
	writeFakeExecutable(t, filepath.Join(f.binDir, "runuser"), "#!/bin/sh\nshift 3\nexec \"$@\"\n")
	writeFakeExecutable(t, filepath.Join(f.binDir, "id"), "#!/bin/sh\nexec /usr/bin/id -u\n")
}

func writeDrupalTestingReceipt(t *testing.T, f *scaffoldFixture, enabled bool) {
	t.Helper()
	receipt := fmt.Sprintf(`{"version":1,"intent":{"webroot":"web","major":"11","testing":%t}}`, enabled)
	if err := os.WriteFile(filepath.Join(f.appRoot, ".lando-drupal-scaffold-complete"), []byte(receipt), 0o644); err != nil {
		t.Fatal(err)
	}
}

func seedExistingDrupalOutput(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("existing\n"), 0o755); err != nil {
		t.Fatal(err)
	}
}
