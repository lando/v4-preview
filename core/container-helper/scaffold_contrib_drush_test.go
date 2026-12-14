package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestContribDrushConstraint(t *testing.T) {
	empty := contribComposerManifest{}
	none := contribSyncRecord{}
	for _, tc := range []struct{ core, want string }{
		{"^10", drupalDrushConstraint},
		{"^11", drupalDrushConstraint},
		{"^11.5", drupalDrushConstraint},
		{"^10.3 || ^11", drupalDrushConstraint},
		{"^12", drupal12DrushConstraint},
		{">=12", drupal12DrushConstraint},
		{"^11 || ^12", contribDrushMixedConstraint},
		{"^11 | ^12", contribDrushMixedConstraint},
		{"^11|^12", contribDrushMixedConstraint},
		{"11 - 12", contribDrushMixedConstraint},
		{"11-12", contribDrushMixedConstraint},
		{">=11", contribDrushMixedConstraint},
		{">11", contribDrushMixedConstraint},
		{">=10", contribDrushMixedConstraint},
		{"*", contribDrushMixedConstraint},
		{"^9", drupalDrushConstraint},
		{"^13", drupalDrushConstraint},
		{"8.x-1.0", drupalDrushConstraint},
		{"12.x-dev", drupal12DrushConstraint},
		{"11.x-dev", drupalDrushConstraint},
		{"12.0.x-dev", drupal12DrushConstraint},
		{"dev-main", drupal12DrushConstraint},
		{"^12 || !=11", drupal12DrushConstraint},
		{"^11 || dev-main", contribDrushMixedConstraint},
		{"^11 || !=12", drupalDrushConstraint},
		{"!=11", drupalDrushConstraint},
		{"^12 !=12.0.1", drupal12DrushConstraint},
		{">=11 !=11.2", contribDrushMixedConstraint},
		{"^12.0-beta1", drupal12DrushConstraint},
		{"12.0.0-rc1", drupal12DrushConstraint},
		{">=12.0.0-alpha1", drupal12DrushConstraint},
		{">= 12", drupal12DrushConstraint},
		{"^12@dev", drupal12DrushConstraint},
		{"==12.0.0", drupal12DrushConstraint},
		{">=11 <12", drupalDrushConstraint},
		{">=11 <12.0.0", drupalDrushConstraint},
		{">=11.5, <12.1", contribDrushMixedConstraint},
		{"~11.5 || ~12.0", contribDrushMixedConstraint},
		{"11 - 11.9", drupalDrushConstraint},
		{"11 - 12.0", contribDrushMixedConstraint},
		{"11 - 12@dev", contribDrushMixedConstraint},
		{"12.0.0-beta1 - 12.1@beta", drupal12DrushConstraint},
		{">=11@dev <12", drupalDrushConstraint},
	} {
		t.Run(tc.core, func(t *testing.T) {
			if got := contribDrushConstraint(tc.core); got != tc.want {
				t.Fatalf("contribDrushConstraint(%q) = %q, want %q", tc.core, got, tc.want)
			}
			desired, err := desiredContribRequirements(tc.core, empty, empty, none)
			if err != nil || desired.Require["drush/drush"] != tc.want || desired.Require["drupal/core-recommended"] != tc.core {
				t.Fatalf("desired = %+v, err = %v, want drush %q at core %q", desired, err, tc.want, tc.core)
			}
		})
	}
}

func assertContribDrushStability(t *testing.T, f *scaffoldFixture, wantDev bool) {
	t.Helper()
	manifest := readFakeJSON(filepath.Join(f.appRoot, "composer.json"))
	if wantDev {
		if manifest["minimum-stability"] != "dev" || manifest["prefer-stable"] != true {
			t.Fatalf("Drupal 12 site missing stability flags: %v", manifest)
		}
		return
	}
	if manifest["minimum-stability"] == "dev" {
		t.Fatalf("Drupal 10/11 site should not set minimum-stability to dev: %v", manifest)
	}
}

func TestDrupalContribSyncUsesDrush14DevForDrupal12(t *testing.T) {
	f := newContribFixture(t)
	contribTestMount(t, f, "module", "example", "type: module\n")
	if code := f.run(t, contribSyncCommand, "module", "example", "^12"); code != 0 {
		t.Fatalf("sync exited %d: %s", code, f.stderr.String())
	}
	stage := filepath.Join(f.appRoot, ".lando-scaffold", "drupal-contrib-sync")
	assertContribCalls(t, f,
		[]string{"create-project", "--no-install", "--no-scripts", "--no-interaction", "drupal/recommended-project:^12", stage},
		[]string{"--working-dir=" + stage, "require", "--no-update", "--no-interaction", "drupal/core-composer-scaffold:^12", "drupal/core-project-message:^12", "drupal/core-recommended:^12", "drush/drush:" + drupal12DrushConstraint},
		[]string{"--working-dir=" + stage, "require", "--dev", "--no-update", "--no-interaction", "drupal/coder:*", "drupal/core-dev:^12"},
		[]string{"--working-dir=" + stage, "config", "--no-plugins", "--no-interaction", "minimum-stability", "dev"},
		[]string{"--working-dir=" + stage, "update", "--no-install", "--no-scripts", "--no-plugins", "--no-interaction"},
		[]string{"install", "--no-interaction"})
	site, err := readContribComposer(f.appRoot)
	if err != nil || site.Require["drush/drush"] != drupal12DrushConstraint {
		t.Fatalf("Drupal 12 Drush = %q (%v)", site.Require["drush/drush"], err)
	}
	assertContribDrushStability(t, f, true)
	if record := loadContribSyncRecord(contribMarker(f)); record.Require["drush/drush"] != drupal12DrushConstraint {
		t.Fatalf("record Drush = %q", record.Require["drush/drush"])
	}
}

func TestDrupalContribSyncLeavesStabilityOnDrupal11(t *testing.T) {
	f, _ := completedContrib(t, `{}`)
	assertContribDrushStability(t, f, false)
	site, err := readContribComposer(f.appRoot)
	if err != nil || site.Require["drush/drush"] != drupalDrushConstraint {
		t.Fatalf("Drupal 11 Drush = %q (%v)", site.Require["drush/drush"], err)
	}
}

func TestDrupalContribSyncSetsDevStabilityWhenSwitchingToDrupal12(t *testing.T) {
	f, _ := completedContrib(t, `{}`)
	assertContribDrushStability(t, f, false)
	runContribSync(t, f, "^12")
	site, err := readContribComposer(f.appRoot)
	if err != nil || site.Require["drush/drush"] != drupal12DrushConstraint {
		t.Fatalf("switched Drush = %q (%v)", site.Require["drush/drush"], err)
	}
	assertContribDrushStability(t, f, true)
}

func TestDrupalContribSyncMixed11And12UsesDrushUnion(t *testing.T) {
	f := newContribFixture(t)
	contribTestMount(t, f, "module", "example", "type: module\n")
	if code := f.run(t, contribSyncCommand, "module", "example", "^11 || ^12"); code != 0 {
		t.Fatalf("sync exited %d: %s", code, f.stderr.String())
	}
	site, err := readContribComposer(f.appRoot)
	if err != nil || site.Require["drush/drush"] != contribDrushMixedConstraint {
		t.Fatalf("mixed 11+12 Drush = %q (%v)", site.Require["drush/drush"], err)
	}
	assertContribDrushStability(t, f, true)
}

func TestDrupalContribSyncLeavesDevStabilityWhenSwitchingToDrupal11(t *testing.T) {
	f, _ := completedContrib(t, `{}`)
	runContribSync(t, f, "^12")
	assertContribDrushStability(t, f, true)
	runContribSync(t, f, "^11")
	site, err := readContribComposer(f.appRoot)
	if err != nil || site.Require["drush/drush"] != drupalDrushConstraint {
		t.Fatalf("switched Drush = %q (%v)", site.Require["drush/drush"], err)
	}
	assertContribDrushStability(t, f, true)
}

func TestContribStabilityEdits(t *testing.T) {
	devDrush := contribSyncRecord{Require: map[string]string{"drush/drush": drupal12DrushConstraint}}
	for _, tc := range []struct {
		name     string
		composer string
		desired  contribSyncRecord
		want     [][2]string
	}{
		{"stable Drush leaves stability alone", `{"minimum-stability": "stable"}`,
			contribSyncRecord{Require: map[string]string{"drush/drush": drupalDrushConstraint}}, nil},
		{"site-owned Drush leaves stability alone", `{}`, contribSyncRecord{}, nil},
		{"recommended project template", `{"minimum-stability": "stable", "prefer-stable": true}`, devDrush,
			[][2]string{{"minimum-stability", "dev"}}},
		{"missing keys", `{}`, devDrush,
			[][2]string{{"minimum-stability", "dev"}, {"prefer-stable", "true"}}},
		{"authored alpha and prefer-stable false", `{"minimum-stability": "alpha", "prefer-stable": false}`, devDrush,
			[][2]string{{"minimum-stability", "dev"}}},
		{"already dev", `{"minimum-stability": "dev", "prefer-stable": true}`, devDrush, nil},
		{"extension Drush in require-dev", `{}`,
			contribSyncRecord{RequireDev: map[string]string{"drush/drush": "^14@dev"}},
			[][2]string{{"minimum-stability", "dev"}, {"prefer-stable", "true"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "composer.json")
			if err := os.WriteFile(path, []byte(tc.composer), 0o644); err != nil {
				t.Fatal(err)
			}
			got, err := contribStabilityEdits(path, tc.desired)
			if err != nil || !slices.Equal(got, tc.want) {
				t.Fatalf("contribStabilityEdits = %v (%v), want %v", got, err, tc.want)
			}
		})
	}
}

func TestDrupalContribSyncPreferStableFalseDoesNotRetriggerUpdate(t *testing.T) {
	f := newContribFixture(t)
	contribTestMount(t, f, "module", "example", "type: module\n")
	runContribSync(t, f, "^12")
	assertContribDrushStability(t, f, true)
	site := filepath.Join(f.appRoot, "composer.json")
	manifest := readFakeJSON(site)
	manifest["prefer-stable"] = false
	writeFakeJSON(site, manifest)
	clearContribCalls(t, f)
	runContribSync(t, f, "^12")
	assertContribCalls(t, f)
}
