package main

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestDrupalContribSyncDerivesCoreAndDrushFromVersion(t *testing.T) {
	for _, tc := range []struct {
		version, php, core, drush string
		devStability              bool
	}{
		{"10", "8.1", "^10", "^12.5 || ^13.8", false},
		{"11", "8.3", "^11", "^12.5 || ^13.8", false},
		{"11.4", "8.3", "~11.4.0", "^12.5 || ^13.8", false},
		{"12", "8.5", "^12", "^14@dev", true},
		{"12.0", "9.0", "~12.0.0", "^14@dev", true},
	} {
		t.Run(tc.version, func(t *testing.T) {
			f := newContribFixture(t)
			contribTestMount(t, f, "module", "example", "type: module\n")
			writeFakePHP(t, f, tc.php)

			runContribSync(t, f, tc.version)

			site, err := readContribComposer(f.appRoot)
			if err != nil || site.Require["drush/drush"] != tc.drush || site.Require["drupal/core-recommended"] != tc.core ||
				site.Require["drupal/core-composer-scaffold"] != tc.core || site.Require["drupal/core-project-message"] != tc.core ||
				site.RequireDev["drupal/core-dev"] != tc.core {
				t.Fatalf("site requirements = %+v (%v), want Drush %q and core %q", site, err, tc.drush, tc.core)
			}
			assertContribDrushStability(t, f, tc.devStability)
		})
	}
}

func assertContribDrushStability(t *testing.T, f *scaffoldFixture, wantDev bool) {
	t.Helper()
	manifest := readFakeJSON(filepath.Join(f.appRoot, "composer.json"))
	if wantDev {
		if manifest["minimum-stability"] != "dev" || manifest["prefer-stable"] != true {
			t.Fatalf("site missing dev stability flags: %v", manifest)
		}
		return
	}
	if manifest["minimum-stability"] == "dev" {
		t.Fatalf("stable Drush should not set minimum-stability to dev: %v", manifest)
	}
}

func TestDrupalContribSyncUsesDrush14DevForDrupal12(t *testing.T) {
	f := newContribFixture(t)
	contribTestMount(t, f, "module", "example", "type: module\n")
	runContribSync(t, f, "12")
	stage := filepath.Join(f.appRoot, ".lando-scaffold", "drupal-contrib-sync")
	assertContribCalls(t, f,
		[]string{"create-project", "--no-install", "--no-scripts", "--no-plugins", "--no-interaction", "drupal/recommended-project:^12", stage},
		[]string{"--working-dir=" + stage, "require", "--no-update", "--no-interaction", "drupal/core-composer-scaffold:^12", "drupal/core-project-message:^12", "drupal/core-recommended:^12", "drush/drush:^14@dev"},
		[]string{"--working-dir=" + stage, "require", "--dev", "--no-update", "--no-interaction", "drupal/coder:*", "drupal/core-dev:^12"},
		[]string{"--working-dir=" + stage, "config", "--no-plugins", "--no-interaction", "minimum-stability", "dev"},
		[]string{"--working-dir=" + stage, "update", "--no-install", "--no-scripts", "--no-plugins", "--no-interaction"},
		[]string{"install", "--no-interaction"})
	if record := loadContribSyncRecord(contribMarker(f)); record.Require["drush/drush"] != "^14@dev" {
		t.Fatalf("record Drush = %q", record.Require["drush/drush"])
	}
}

func TestDrupalContribSyncWarnsOnceForDrupal10OnlyWhenUsingComposer(t *testing.T) {
	f := newContribFixture(t)
	contribTestMount(t, f, "module", "example", "type: module\n")
	runContribSync(t, f, "10")
	if warning := f.stderr.String(); strings.Count(warning, "2026-12-11") != 1 || !strings.Contains(warning, "11 or 12") {
		t.Fatalf("expected one Drupal 10 end-of-life warning with alternatives: %s", warning)
	}
	clearContribCalls(t, f)
	writeFakePHP(t, f, "8.0")

	runContribSync(t, f, "10")

	if f.stderr.Len() != 0 {
		t.Fatalf("unchanged Drupal 10 site printed a warning: %s", f.stderr.String())
	}
	assertContribCalls(t, f)
}

func TestDrupalContribSyncSetsDevStabilityWhenSwitchingToDrupal12(t *testing.T) {
	f, _ := completedContrib(t, `{}`)
	assertContribDrushStability(t, f, false)
	runContribSync(t, f, "12")
	site, err := readContribComposer(f.appRoot)
	if err != nil || site.Require["drush/drush"] != "^14@dev" {
		t.Fatalf("switched Drush = %q (%v)", site.Require["drush/drush"], err)
	}
	assertContribDrushStability(t, f, true)
}

func TestDrupalContribSyncUsesExtensionDrushForStability(t *testing.T) {
	f := newContribFixture(t)
	mount := contribTestMount(t, f, "module", "example", "type: module\n")
	writeContribTestFile(t, filepath.Join(mount, "composer.json"), `{"require-dev":{"drush/drush":"^13@dev"}}`)

	runContribSync(t, f, "11")

	site, err := readContribComposer(f.appRoot)
	if err != nil || site.RequireDev["drush/drush"] != "^13@dev" || site.Require["drush/drush"] != "" {
		t.Fatalf("extension Drush not kept in require-dev: %+v (%v)", site, err)
	}
	assertContribDrushStability(t, f, true)
}

func TestDrupalContribSyncLeavesDevStabilityWhenSwitchingToDrupal11(t *testing.T) {
	f, _ := completedContrib(t, `{}`)
	runContribSync(t, f, "12")
	assertContribDrushStability(t, f, true)
	runContribSync(t, f, "11")
	site, err := readContribComposer(f.appRoot)
	if err != nil || site.Require["drush/drush"] != "^12.5 || ^13.8" {
		t.Fatalf("switched Drush = %q (%v)", site.Require["drush/drush"], err)
	}
	assertContribDrushStability(t, f, true)
}

func TestDrupalStabilityEdits(t *testing.T) {
	for _, tc := range []struct {
		name     string
		composer string
		drush    string
		want     [][2]string
	}{
		{"stable Drush leaves stability alone", `{"minimum-stability": "stable"}`, "^12.5 || ^13.8", nil},
		{"site-owned Drush leaves stability alone", `{}`, "", nil},
		{"recommended project template", `{"minimum-stability": "stable", "prefer-stable": true}`, "^14@dev",
			[][2]string{{"minimum-stability", "dev"}}},
		{"missing keys", `{}`, "^14@dev", [][2]string{{"minimum-stability", "dev"}, {"prefer-stable", "true"}}},
		{"authored alpha and prefer-stable false", `{"minimum-stability": "alpha", "prefer-stable": false}`, "^14@dev",
			[][2]string{{"minimum-stability", "dev"}}},
		{"already dev", `{"minimum-stability": "dev", "prefer-stable": true}`, "^14@dev", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "composer.json")
			if err := os.WriteFile(path, []byte(tc.composer), 0o644); err != nil {
				t.Fatal(err)
			}
			got, err := drupalStabilityEdits(path, tc.drush)
			if err != nil || !slices.Equal(got, tc.want) {
				t.Fatalf("drupalStabilityEdits = %v (%v), want %v", got, err, tc.want)
			}
		})
	}
}

func TestDrupalContribSyncPreferStableFalseDoesNotRetriggerUpdate(t *testing.T) {
	f := newContribFixture(t)
	contribTestMount(t, f, "module", "example", "type: module\n")
	runContribSync(t, f, "12")
	assertContribDrushStability(t, f, true)
	site := filepath.Join(f.appRoot, "composer.json")
	manifest := readFakeJSON(site)
	manifest["prefer-stable"] = false
	writeFakeJSON(site, manifest)
	clearContribCalls(t, f)
	writeFakePHP(t, f, "8.4")

	runContribSync(t, f, "12")

	assertContribCalls(t, f)
	if !strings.Contains(f.stdout.String(), "is up to date") {
		t.Fatalf("unchanged sync did not report completion: %s", f.stdout.String())
	}
}
