package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDrupalClonePreparesTestingBeforeComposerInstall(t *testing.T) {
	for _, tc := range []struct {
		name, dependency string
		cms, receipt     bool
	}{
		{"core", "drupal/core", false, false},
		{"recommended core with receipt", "drupal/core-recommended", false, true},
		{"CMS with receipt", "drupal/cms", true, true},
		{"CMS starter", "drupal/drupal_cms_starter", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newScaffoldFixture(t, nil)
			fakeDrupalWorker(t, f)
			writeDrupalComposerManifest(t, f, fmt.Sprintf(`{"require":{%q:"*"},"require-dev":{"drupal/core-dev":"*"}}`, tc.dependency))
			command := "drupal-scaffold"
			args := []string{"11", "web", "--testing=true"}
			receipt := `{"version":1,"intent":{"webroot":"web","major":"11","testing":true}}`
			if tc.cms {
				command = "drupal-cms-scaffold"
				args = args[1:]
				receipt = `{"version":1,"intent":{"webroot":"web","major":"2","testing":true,"cms":true}}`
			}
			if tc.receipt {
				if err := os.WriteFile(filepath.Join(f.appRoot, ".lando-"+command+"-complete"), []byte(receipt), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			if f.run(t, command, args...) != 0 {
				t.Fatalf("clone could not start before install: %s", f.stderr.String())
			}
			for _, path := range []string{"web/sites/simpletest/browser_output", "web/sites/default/files/simpletest"} {
				if !isDirectory(filepath.Join(f.appRoot, path)) {
					t.Errorf("test directory was not prepared: %s", path)
				}
			}
			if !strings.Contains(f.stdout.String(), "lando composer install") {
				t.Errorf("no dependency install hint: %s", f.stdout.String())
			}
			mustEqualStrings(t, f.calls(t), nil)
		})
	}
}
