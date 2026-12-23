package main

import (
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDrupalAdoptedSitePreparesTestingWithoutDrush(t *testing.T) {
	for _, recipe := range []struct {
		command string
		args    []string
	}{
		{"drupal-scaffold", []string{"11", "web", "--testing=true"}},
		{"drupal-cms-scaffold", []string{"web", "--testing=true"}},
	} {
		t.Run(recipe.command, func(t *testing.T) {
			f := newScaffoldFixture(t, nil)
			writeDrupalComposerManifest(t, f, `{}`)
			for _, path := range []string{"web/index.php", "web/core/lib/Drupal.php", "vendor/bin/phpunit"} {
				seedExistingDrupalOutput(t, filepath.Join(f.appRoot, path))
			}
			fakeDrupalWorker(t, f)
			if f.run(t, recipe.command, recipe.args...) != 0 {
				t.Fatalf("existing checkout could not start: %s", f.stderr.String())
			}
			for _, path := range []string{"web/sites/simpletest/browser_output", "web/sites/default/files/simpletest"} {
				if !isDirectory(filepath.Join(f.appRoot, path)) {
					t.Errorf("test directory was not prepared: %s", path)
				}
			}
			mustEqualStrings(t, f.calls(t), nil)
		})
	}
}

func TestDrupalScaffoldStagesAndPromotes(t *testing.T) {
	fixture := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})

	if code := fixture.run(t, "drupal-scaffold", "11", "/app/docroot", "--testing=false"); code != 0 {
		t.Fatalf("drupal-scaffold exited %d: %s", code, fixture.stderr.String())
	}
	for _, path := range []string{"composer.json", "vendor/bin/drush", "docroot/index.php", "docroot/core", ".lando-drupal-scaffold-complete"} {
		if !pathExists(filepath.Join(fixture.appRoot, filepath.FromSlash(path))) {
			t.Fatalf("missing %s", path)
		}
	}
	data, err := os.ReadFile(filepath.Join(fixture.appRoot, "phpstan.neon.dist"))
	if err != nil || !strings.Contains(string(data), "docroot/modules") {
		t.Fatalf("PHPStan config did not follow docroot: %s (%v)", data, err)
	}
	if pathExists(filepath.Join(fixture.appRoot, ".lando-drupal-scaffold-manifest")) {
		t.Fatal("completion left its manifest behind")
	}
}

func TestDrupalScaffoldRejectsInvalidArgumentsBeforeComposer(t *testing.T) {
	fixture := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
	if code := fixture.run(t, "drupal-scaffold", "10", "web", "--testing=false"); code != 0 {
		t.Fatalf("drupal-scaffold exited %d: %s", code, fixture.stderr.String())
	}
	if len(fixture.calls(t)) == 0 {
		t.Fatal("the major argument did not reach Composer")
	}
	if warning := fixture.stderr.String(); strings.Count(warning, "2026-12-11") != 1 || !strings.Contains(warning, "11 or 12") {
		t.Fatalf("expected one Drupal 10 end-of-life warning with alternatives: %s", warning)
	}

	unsupported := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
	if code := unsupported.run(t, "drupal-scaffold", "13", "web", "--testing=false"); code != 1 ||
		!strings.Contains(unsupported.stderr.String(), "Supported majors: 10, 11, 12.") || len(unsupported.calls(t)) != 0 {
		t.Fatalf("unsupported major reached Composer or lacked remediation: %s", unsupported.stderr.String())
	}

	for _, testCase := range [][]string{{}, {"eleven"}, {"10", "11"}, {"11", "public/site", "--testing=false"}, {"11", "vendor", "--testing=false"}} {
		invalid := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
		if code := invalid.run(t, "drupal-scaffold", testCase...); code == 0 {
			t.Fatalf("%v was accepted", testCase)
		}
		remediation := "lando start"
		if len(testCase) == 3 {
			remediation = "recipe.options.webroot"
		}
		if !strings.Contains(invalid.stderr.String(), remediation) || len(invalid.calls(t)) != 0 {
			t.Fatalf("invalid argv %v reached Composer or lacked remediation: %s", testCase, invalid.stderr.String())
		}
		if pathExists(filepath.Join(invalid.appRoot, scaffoldLockName)) || pathExists(filepath.Join(invalid.appRoot, scaffoldStageRoot)) {
			t.Fatalf("invalid argv %v mutated the project", testCase)
		}
	}
}

func TestDrupalScaffoldCompletionAndRepair(t *testing.T) {
	fixture := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
	if code := fixture.run(t, "drupal-scaffold", "11", "web", "--testing=false"); code != 0 {
		t.Fatalf("first run exited %d: %s", code, fixture.stderr.String())
	}

	marker := filepath.Join(fixture.appRoot, ".lando-drupal-scaffold-complete")
	info, err := os.Stat(marker)
	if err != nil || info.Mode().Perm() != 0o644 {
		t.Fatalf("receipt is not published with mode 0644: %v (%v)", info, err)
	}
	lock := filepath.Join(fixture.appRoot, scaffoldLockName)
	if err := os.Mkdir(lock, 0o755); err != nil {
		t.Fatal(err)
	}
	callsBeforeRetry := fixture.calls(t)
	writeFakePHP(t, fixture, "8.2")
	if code := fixture.run(t, "drupal-scaffold", "11", "/app/web", "--testing=false"); code != 0 {
		t.Fatalf("completed scaffold tried to acquire the lock: %s", fixture.stderr.String())
	}
	if err := os.Remove(filepath.Join(fixture.appRoot, "vendor", "bin", "drush")); err != nil {
		t.Fatal(err)
	}
	if code := fixture.run(t, "drupal-scaffold", "11", "web", "--testing=false"); code == 0 {
		t.Fatal("missing required output was accepted")
	}
	if message := fixture.stderr.String(); !strings.Contains(message, "vendor/bin/drush") || !strings.Contains(message, "lando composer install") {
		t.Fatalf("missing output did not give a repair diagnostic: %s", message)
	}
	mustEqualStrings(t, fixture.calls(t), callsBeforeRetry)
}

func TestDrupalScaffoldResumesWithoutRestaging(t *testing.T) {
	fixture := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
	fixture.kill(t, "drupal-scaffold", "sibling-promoted", "11", "web", "--testing=false")
	if code := fixture.run(t, "drupal-scaffold", "10", "nested/docroot", "--testing=true"); code == 0 || !strings.Contains(fixture.stderr.String(), `resume with webroot "web", Drupal major "11" and testing=false`) {
		t.Fatalf("changed intent did not preserve the interrupted promotion: %s", fixture.stderr.String())
	}

	if code := fixture.run(t, "drupal-scaffold", "11", "web", "--testing=false"); code != 0 {
		t.Fatalf("resume exited %d: %s", code, fixture.stderr.String())
	}
	staged := 0
	for _, call := range fixture.calls(t) {
		if call == "create-project" {
			staged++
		}
	}
	if staged != 1 {
		t.Fatalf("resume restaged Drupal %d times", staged)
	}
}

func TestDrupalCmsScaffoldRunsThePinnedSequence(t *testing.T) {
	fixture := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "cms"})

	if code := fixture.run(t, "drupal-cms-scaffold", "docroot", "--testing=false"); code != 0 {
		t.Fatalf("drupal-cms-scaffold exited %d: %s", code, fixture.stderr.String())
	}
	mustEqualStrings(t, fixture.calls(t), []string{
		"create-project",
		"config --no-plugins allow-plugins.dealerdirect/phpcodesniffer-composer-installer true",
		"config --no-plugins allow-plugins.phpstan/extension-installer true",
		"config",
		"require --no-update drupal/svg_image:3.x-dev enshrined/svg-sanitize:^1.0 drupal/drupal_cms_starter:^2 drupal/gin_toolbar:^3",
		"require --dev --no-update " + lintPackageArguments,
		"update",
		"audit",
		"install",
		"run-script post-create-project-cmd",
		"audit",
	})
	assertFileText(t, filepath.Join(fixture.appRoot, "phpcs.xml.dist"), strings.ReplaceAll(drupalPHPCSConfig, "web/", "docroot/"))
	assertFileText(t, filepath.Join(fixture.appRoot, "phpstan.neon.dist"), strings.ReplaceAll(drupalPHPStanConfig, "web/", "docroot/"))
	for _, bin := range []string{"drush", "phpcs", "phpcbf", "phpstan"} {
		if !executableFile(filepath.Join(fixture.appRoot, "vendor", "bin", bin)) {
			t.Fatalf("missing executable %s", bin)
		}
	}
	data, err := os.ReadFile(filepath.Join(fixture.appRoot, "composer.json"))
	if err != nil {
		t.Fatal(err)
	}
	var project struct {
		Require map[string]string `json:"require"`
		Config  struct {
			AllowPlugins map[string]bool `json:"allow-plugins"`
		} `json:"config"`
	}
	if err := json.Unmarshal(data, &project); err != nil {
		t.Fatal(err)
	}
	if got := project.Require["drupal/gin_toolbar"]; got != "^3" {
		t.Fatalf("promoted gin_toolbar requirement = %q, want ^3", got)
	}
	wantPlugins := map[string]bool{
		"composer/installers":                            true,
		"dealerdirect/phpcodesniffer-composer-installer": true,
		"phpstan/extension-installer":                    true,
	}
	if !maps.Equal(project.Config.AllowPlugins, wantPlugins) {
		t.Fatalf("promoted allow-plugins = %v, want %v", project.Config.AllowPlugins, wantPlugins)
	}
	for _, path := range []string{
		"composer.json",
		"composer.lock",
		"vendor/bin/drush",
		"docroot/index.php",
		"recipes/drupal_cms_starter/recipe.yml",
		".lando-drupal-cms-scaffold-complete",
	} {
		if !pathExists(filepath.Join(fixture.appRoot, filepath.FromSlash(path))) {
			t.Fatalf("missing %s", path)
		}
	}
	if pathExists(filepath.Join(fixture.appRoot, ".lando-drupal-cms-scaffold-manifest")) {
		t.Fatal("completion left its manifest behind")
	}
	assertFileText(t, filepath.Join(fixture.appRoot, "docroot", "early.txt"), "early\n")
	for _, path := range []string{"web", "vendor/bin/composer"} {
		if pathExists(filepath.Join(fixture.appRoot, filepath.FromSlash(path))) {
			t.Fatalf("unexpected staged output %s was published", path)
		}
	}
}

func TestDrupalCmsScaffoldPublishesNothingWhenGenerationFails(t *testing.T) {
	for _, mode := range []string{"audit-fail", "install-fail", "repo-tamper", "lock-ref", "installed-dirty"} {
		t.Run(mode, func(t *testing.T) {
			fixture := newScaffoldFixture(t, map[string]string{
				"LANDO_TEST_COMPOSER_RECIPE": "cms",
				"LANDO_TEST_COMPOSER_MODE":   mode,
			})
			if err := os.WriteFile(filepath.Join(fixture.appRoot, "user.txt"), []byte("keep me\n"), 0o644); err != nil {
				t.Fatal(err)
			}

			if code := fixture.run(t, "drupal-cms-scaffold", "web", "--testing=false"); code == 0 {
				t.Fatalf("%s did not fail", mode)
			}
			assertDirectoryNames(t, fixture.appRoot, []string{"user.txt"})
			assertFileText(t, filepath.Join(fixture.appRoot, "user.txt"), "keep me\n")
		})
	}
}
