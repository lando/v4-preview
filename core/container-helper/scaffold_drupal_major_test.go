package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDrupalExistingSitePHPUnitAdviceUsesCoreMajor(t *testing.T) {
	for _, tc := range []struct {
		name, command, option, recorded, installed string
		wantHint                                   bool
	}{
		{"Drupal 12 receipt", "drupal-scaffold", "12", "12", "", false},
		{"Drupal 12 receipt and install after requesting 11", "drupal-scaffold", "11", "12", "12.0.0.0", false},
		{"Drupal upgraded to installed 12", "drupal-scaffold", "11", "11", "12.0.0.0", false},
		{"Drupal installed 11 overrides receipt 12", "drupal-scaffold", "12", "12", "11.4.0.0", true},
		{"Drupal receipt 12 overrides request 11", "drupal-scaffold", "11", "12", "", false},
		{"Drupal receipt 11 overrides request 12", "drupal-scaffold", "12", "11", "", true},
		{"Drupal option without installed metadata", "drupal-scaffold", "12", "", "", false},
		{"Drupal adopted on installed 12", "drupal-scaffold", "11", "", "12.0.0.0", false},
		{"Drupal adopted on installed 11", "drupal-scaffold", "12", "", "11.4.0.0", true},
		{"CMS receipt with installed 12", "drupal-cms-scaffold", "", "2", "12.0.0.0", false},
		{"CMS adopted on installed 12", "drupal-cms-scaffold", "", "", "12.0.0.0", false},
		{"CMS adopted on installed 11", "drupal-cms-scaffold", "", "", "11.4.0.0", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recipe := "drupal"
			if tc.command == "drupal-cms-scaffold" {
				recipe = "cms"
			}
			f := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": recipe})
			args := []string{"web", "--testing=true"}
			if tc.option != "" {
				args = append([]string{tc.option}, args...)
			}
			if tc.recorded != "" {
				scaffoldArgs := []string{"web", "--testing=false"}
				if recipe == "drupal" {
					scaffoldArgs = append([]string{tc.recorded}, scaffoldArgs...)
				}
				if f.run(t, tc.command, scaffoldArgs...) != 0 {
					t.Fatalf("first scaffold failed: %s", f.stderr.String())
				}
				fakeDrupalWorker(t, f)
			} else {
				writeDrupalComposerManifest(t, f, `{}`)
			}
			calls := f.calls(t)
			seedExistingDrupalOutput(t, filepath.Join(f.appRoot, "vendor", "autoload.php"))
			if tc.installed != "" {
				metadata := filepath.Join(f.appRoot, "vendor", "composer", "installed.json")
				seedExistingDrupalOutput(t, metadata)
				data := fmt.Sprintf(`{"packages":[{"name":"drupal/core","version_normalized":%q}]}`, tc.installed)
				if err := os.WriteFile(metadata, []byte(data), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			if f.run(t, tc.command, args...) != 0 {
				t.Fatalf("existing site could not start: %s", f.stderr.String())
			}
			output := f.stdout.String() + f.stderr.String()
			if tc.wantHint {
				if !strings.Contains(output, "lando composer require --dev drupal/core-dev -W") {
					t.Errorf("missing PHPUnit advice: %q", output)
				}
			} else if strings.Contains(output, "lando composer require") || strings.Contains(output, "lando composer install") {
				t.Errorf("Drupal 12 unexpectedly got PHPUnit advice: %q", output)
			}
			mustEqualStrings(t, f.calls(t), calls)
		})
	}
}

func writeFakePHP(t *testing.T, fixture *scaffoldFixture, version string) {
	t.Helper()
	writeFakeExecutable(t, filepath.Join(fixture.binDir, "php"), "#!/bin/sh\nprintf '%s\\n' '"+version+"'\n")
}

func TestDrupalComposerRejectsOlderPHP(t *testing.T) {
	for _, tc := range []struct {
		name, command string
		args          []string
	}{
		{"scaffold", "drupal-scaffold", []string{"12", "web", "--testing=false"}},
		{"contrib first build", contribSyncCommand, []string{"module", "example", "12"}},
		{"contrib convergence", contribSyncCommand, []string{"module", "example", "12"}},
		{"contrib resumed install", contribSyncCommand, []string{"module", "example", "12"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var f *scaffoldFixture
			if tc.command == "drupal-scaffold" {
				f = newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})
			} else {
				f = newContribFixture(t)
				contribTestMount(t, f, "module", "example", "type: module\n")
			}
			switch tc.name {
			case "contrib convergence":
				runContribSync(t, f, "11")
			case "contrib resumed install":
				f.kill(t, tc.command, "promoted", tc.args...)
			}
			calls := f.calls(t)
			writeFakePHP(t, f, "8.4")

			code := f.run(t, tc.command, tc.args...)

			if code != 1 || !strings.Contains(f.stderr.String(), "Drupal 12 needs PHP 8.5 or newer") ||
				!strings.Contains(f.stderr.String(), "recipe.options.php") || !strings.Contains(f.stderr.String(), "lando restart") {
				t.Fatalf("expected PHP remediation, got exit %d: %s", code, f.stderr.String())
			}
			mustEqualStrings(t, f.calls(t), calls)
		})
	}
}

func TestDrupalScaffoldReportsMissingPHPBeforeComposer(t *testing.T) {
	f := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal", "PATH": "/no-such-path"})

	code := f.run(t, "drupal-scaffold", "12", "web", "--testing=false")

	if code != 1 || !strings.Contains(f.stderr.String(), "php was not found on PATH") {
		t.Fatalf("expected missing PHP diagnostic, got exit %d: %s", code, f.stderr.String())
	}
	mustEqualStrings(t, f.calls(t), nil)
}

func TestDrupalScaffoldPromotesDrupal12WithDevDrush(t *testing.T) {
	f := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})

	if code := f.run(t, "drupal-scaffold", "12", "web", "--testing=false"); code != 0 {
		t.Fatalf("scaffold exited %d: %s", code, f.stderr.String())
	}

	requirements, err := readContribComposer(f.appRoot)
	if err != nil || requirements.Require["drush/drush"] != "^14@dev" {
		t.Fatalf("Drush requirement = %q (%v), want ^14@dev", requirements.Require["drush/drush"], err)
	}
	manifest := readFakeJSON(filepath.Join(f.appRoot, "composer.json"))
	if manifest["minimum-stability"] != "dev" || manifest["prefer-stable"] != true {
		t.Fatalf("scaffolded Drupal 12 needs dev stability with stable preference: %v", manifest)
	}
}

func TestDrupalScaffoldPreservesStableComposerDefaults(t *testing.T) {
	for _, major := range []string{"10", "11"} {
		t.Run(major, func(t *testing.T) {
			f := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_RECIPE": "drupal"})

			if code := f.run(t, "drupal-scaffold", major, "web", "--testing=false"); code != 0 {
				t.Fatalf("scaffold exited %d: %s", code, f.stderr.String())
			}

			requirements, err := readContribComposer(f.appRoot)
			if err != nil || requirements.Require["drush/drush"] != "^12.5 || ^13.8" {
				t.Fatalf("Drush requirement = %q (%v), want ^12.5 || ^13.8", requirements.Require["drush/drush"], err)
			}
			manifest := readFakeJSON(filepath.Join(f.appRoot, "composer.json"))
			if manifest["minimum-stability"] != nil || manifest["prefer-stable"] != nil {
				t.Fatalf("scaffolding unexpectedly changed Composer stability: %v", manifest)
			}
		})
	}
}
