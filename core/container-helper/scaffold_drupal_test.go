package main

import (
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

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

func writeFakePHP(t *testing.T, fixture *scaffoldFixture, version string) {
	t.Helper()
	writeFakeExecutable(t, filepath.Join(fixture.binDir, "php"), "#!/bin/sh\nprintf '%s\\n' '"+version+"'\n")
}

func TestDrupalScaffoldRequiresCurrentDrushOnSupportedMajors(t *testing.T) {
	for _, major := range []string{"10", "11"} {
		t.Run(major, func(t *testing.T) {
			fixture := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
			if code := fixture.run(t, "drupal-scaffold", major, "web", "--testing=false"); code != 0 {
				t.Fatalf("drupal-scaffold %s exited %d: %s", major, code, fixture.stderr.String())
			}
			found := false
			for _, call := range fixture.calls(t) {
				if strings.Contains(call, "drush/drush:"+drupalSupportedDrushConstraint) {
					found = true
					break
				}
			}
			if !found {
				t.Fatalf("Drupal %s did not require drush/drush:%s: %v", major, drupalSupportedDrushConstraint, fixture.calls(t))
			}
		})
	}
}

func TestDrupalScaffoldRejectsDrupal12WhenPHPIsTooOld(t *testing.T) {
	fixture := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
	writeFakePHP(t, fixture, "8.4")
	if code := fixture.run(t, "drupal-scaffold", "12", "web", "--testing=false"); code == 0 {
		t.Fatal("Drupal 12 on PHP 8.4 was accepted")
	}
	message := fixture.stderr.String()
	if !strings.Contains(message, "PHP 8.5 or newer") || !strings.Contains(message, "PHP 8.4") || !strings.Contains(message, "recipe.options.php") {
		t.Fatalf("PHP floor diagnostic was missing: %s", message)
	}
	if len(fixture.calls(t)) != 0 {
		t.Fatalf("PHP floor failure reached Composer: %v", fixture.calls(t))
	}
	fixture.assertNoScaffoldState(t)
}

func TestDrupalScaffoldRequiresDrush14DevOnDrupal12(t *testing.T) {
	fixture := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
	writeFakePHP(t, fixture, "8.5")
	if code := fixture.run(t, "drupal-scaffold", "12", "web", "--testing=false"); code != 0 {
		t.Fatalf("drupal-scaffold 12 exited %d: %s", code, fixture.stderr.String())
	}
	calls := fixture.calls(t)
	foundDrush := false
	foundStability := false
	foundPreferStable := false
	for _, call := range calls {
		if strings.Contains(call, "drush/drush:"+drupal12DrushConstraint) {
			foundDrush = true
		}
		if call == "config minimum-stability dev" {
			foundStability = true
		}
		if call == "config prefer-stable true" {
			foundPreferStable = true
		}
		if strings.Contains(call, "drush/drush:"+drupalSupportedDrushConstraint) {
			t.Fatalf("Drupal 12 required the Drupal 10/11 Drush constraint: %v", calls)
		}
	}
	if !foundDrush {
		t.Fatalf("Drupal 12 did not require drush/drush:%s: %v", drupal12DrushConstraint, calls)
	}
	if !foundStability || !foundPreferStable {
		t.Fatalf("Drupal 12 did not set Composer dev stability: %v", calls)
	}
	data, err := os.ReadFile(filepath.Join(fixture.appRoot, "composer.json"))
	if err != nil {
		t.Fatal(err)
	}
	var project struct {
		MinimumStability string `json:"minimum-stability"`
		PreferStable     bool   `json:"prefer-stable"`
	}
	if err := json.Unmarshal(data, &project); err != nil {
		t.Fatal(err)
	}
	if project.MinimumStability != "dev" || !project.PreferStable {
		t.Fatalf("staged composer.json stability = %+v", project)
	}
}

func TestDrupalScaffoldDoesNotChangeComposerStabilityOnSupportedMajors(t *testing.T) {
	for _, major := range []string{"10", "11"} {
		t.Run(major, func(t *testing.T) {
			fixture := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
			if code := fixture.run(t, "drupal-scaffold", major, "web", "--testing=false"); code != 0 {
				t.Fatalf("drupal-scaffold %s exited %d: %s", major, code, fixture.stderr.String())
			}
			for _, call := range fixture.calls(t) {
				if strings.Contains(call, "minimum-stability") || strings.Contains(call, "prefer-stable") {
					t.Fatalf("Drupal %s changed Composer stability: %v", major, fixture.calls(t))
				}
			}
		})
	}
}

func TestDrushConstraintForDrupalMajor(t *testing.T) {
	for _, major := range []string{"10", "11", "13"} {
		got, err := drushConstraintForDrupalMajor(major)
		if err != nil || got != drupalSupportedDrushConstraint {
			t.Fatalf("Drupal %s constraint = %q (%v), want %s", major, got, err, drupalSupportedDrushConstraint)
		}
	}
	got, err := drushConstraintForDrupalMajor("12")
	if err != nil || got != drupal12DrushConstraint {
		t.Fatalf("Drupal 12 constraint = %q (%v), want %s", got, err, drupal12DrushConstraint)
	}
}

func TestDrushConstraintNeedsDevStability(t *testing.T) {
	if drushConstraintNeedsDevStability(drupalSupportedDrushConstraint) {
		t.Fatal("stable Drush constraint requested Composer dev stability")
	}
	if !drushConstraintNeedsDevStability("^14@dev") {
		t.Fatal("^14@dev did not request Composer dev stability")
	}
}

func TestPHPVersionAtLeast(t *testing.T) {
	for _, testCase := range []struct {
		version string
		minimum string
		want    bool
	}{
		{version: "8.5", minimum: "8.5", want: true},
		{version: "8.5.14", minimum: "8.5", want: true},
		{version: "8.6", minimum: "8.5", want: true},
		{version: "8.4", minimum: "8.5", want: false},
		{version: "8.4.10", minimum: "8.5", want: false},
		{version: "7.4", minimum: "8.5", want: false},
	} {
		got, err := phpVersionAtLeast(testCase.version, testCase.minimum)
		if err != nil || got != testCase.want {
			t.Fatalf("phpVersionAtLeast(%q, %q) = %v (%v), want %v", testCase.version, testCase.minimum, got, err, testCase.want)
		}
	}
	if _, err := phpVersionAtLeast("eight", "8.5"); err == nil {
		t.Fatal("phpVersionAtLeast accepted a non-numeric version")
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
		"require --no-update drupal/svg_image:3.x-dev enshrined/svg-sanitize:^1.0 drupal/drupal_cms_starter:^2",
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
		Config struct {
			AllowPlugins map[string]bool `json:"allow-plugins"`
		} `json:"config"`
	}
	if err := json.Unmarshal(data, &project); err != nil {
		t.Fatal(err)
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
