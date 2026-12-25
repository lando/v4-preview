package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type dotenvBlockCase struct {
	Name     string `json:"name"`
	Seed     string `json:"seed"`
	Stub     string `json:"stub"`
	Expected string `json:"expected"`
}

func readDotenvBlockContract(t *testing.T) []dotenvBlockCase {
	t.Helper()
	data, err := os.ReadFile("testdata/dotenv-block-contract.json")
	if err != nil {
		t.Fatal(err)
	}
	var contract struct {
		Cases []dotenvBlockCase `json:"cases"`
	}
	if err := json.Unmarshal(data, &contract); err != nil {
		t.Fatal(err)
	}
	if len(contract.Cases) == 0 {
		t.Fatal("missing dotenv block contract cases")
	}
	return contract.Cases
}

func writeDotenvFixture(t *testing.T, path, content string) os.FileInfo {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o640); err != nil {
		t.Fatal(err)
	}
	return statDotenvFixture(t, path)
}

func statDotenvFixture(t *testing.T, path string) os.FileInfo {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info
}

func TestSeedDotenvStubByteContract(t *testing.T) {
	for _, testCase := range readDotenvBlockContract(t) {
		t.Run(testCase.Name, func(t *testing.T) {
			s := &scaffold{appRoot: t.TempDir()}
			dotenv := filepath.Join(s.appRoot, ".env")
			original := writeDotenvFixture(t, dotenv, testCase.Stub)
			writeDotenvFixture(t, filepath.Join(s.appRoot, ".env.example"), testCase.Seed)

			if err := seedDotenvStub(s); err != nil {
				t.Fatal(err)
			}

			assertFileText(t, dotenv, testCase.Expected)
			seeded := statDotenvFixture(t, dotenv)
			if seeded.Mode() != original.Mode() {
				t.Fatalf(".env mode = %v, want %v", seeded.Mode(), original.Mode())
			}
			if testCase.Expected == testCase.Stub && !os.SameFile(original, seeded) {
				t.Fatal("seeding identical bytes replaced .env")
			}

			if err := seedDotenvStub(s); err != nil {
				t.Fatal(err)
			}
			assertFileText(t, dotenv, testCase.Expected)
			if !os.SameFile(seeded, statDotenvFixture(t, dotenv)) {
				t.Fatal("second seeding attempt replaced .env")
			}
		})
	}
}

func TestSeedDotenvStubPreservesUnterminatedClose(t *testing.T) {
	testCase := readDotenvBlockContract(t)[0]
	s := &scaffold{appRoot: t.TempDir()}
	dotenv := filepath.Join(s.appRoot, ".env")
	writeDotenvFixture(t, dotenv, strings.TrimSuffix(testCase.Stub, "\n"))
	writeDotenvFixture(t, filepath.Join(s.appRoot, ".env.example"), testCase.Seed)

	if err := seedDotenvStub(s); err != nil {
		t.Fatal(err)
	}

	assertFileText(t, dotenv, strings.TrimSuffix(testCase.Expected, "\n"))
}

func TestSeedDotenvStubLeavesIneligibleFilesUntouched(t *testing.T) {
	testCase := readDotenvBlockContract(t)[0]
	for _, input := range []struct {
		name string
		env  string
		seed string
	}{
		{"duplicate open", "# >>> lando:dotenv >>>\n" + testCase.Stub, testCase.Seed},
		{"duplicate close", testCase.Stub + "# <<< lando:dotenv <<<\n", testCase.Seed},
		{"extra trailing newline", testCase.Stub + "\n", testCase.Seed},
		{"invalid UTF-8 stub", strings.Replace(testCase.Stub, "mysql", "\xff", 1), testCase.Seed},
	} {
		t.Run(input.name, func(t *testing.T) {
			s := &scaffold{appRoot: t.TempDir()}
			dotenv := filepath.Join(s.appRoot, ".env")
			original := writeDotenvFixture(t, dotenv, input.env)
			writeDotenvFixture(t, filepath.Join(s.appRoot, ".env.example"), input.seed)

			if err := seedDotenvStub(s); err != nil {
				t.Fatal(err)
			}

			assertFileText(t, dotenv, input.env)
			if !os.SameFile(original, statDotenvFixture(t, dotenv)) {
				t.Fatal("seeding replaced an ineligible .env")
			}
		})
	}
}

func TestSeedDotenvStubDoesNotFollowSymlinks(t *testing.T) {
	testCase := readDotenvBlockContract(t)[0]
	for _, symlink := range []string{".env", ".env.example"} {
		t.Run(symlink, func(t *testing.T) {
			s := &scaffold{appRoot: t.TempDir()}
			for name, text := range map[string]string{".env": testCase.Stub, ".env.example": testCase.Seed} {
				path := filepath.Join(s.appRoot, name)
				if name == symlink {
					writeDotenvFixture(t, path+".real", text)
					if err := os.Symlink(path+".real", path); err != nil {
						t.Fatal(err)
					}
				} else {
					writeDotenvFixture(t, path, text)
				}
			}

			if err := seedDotenvStub(s); err != nil {
				t.Fatal(err)
			}

			assertFileText(t, filepath.Join(s.appRoot, ".env"), testCase.Stub)
			assertFileText(t, filepath.Join(s.appRoot, ".env.example"), testCase.Seed)
			if statDotenvFixture(t, filepath.Join(s.appRoot, symlink)).Mode()&os.ModeSymlink == 0 {
				t.Fatal("seeding replaced the symlink")
			}
		})
	}
}

func TestCreateProjectSeedsDotenvWithAndWithoutScripts(t *testing.T) {
	for _, noScripts := range []bool{false, true} {
		name := "with scripts"
		args := []string{"laravel/laravel"}
		calls := []string{"create-project", "run-script post-root-package-install", "install", "run-script post-create-project-cmd"}
		if noScripts {
			name = "without scripts"
			args = append(args, "--no-scripts")
			calls = []string{"create-project", "install"}
		}
		t.Run(name, func(t *testing.T) {
			fixture := newScaffoldFixture(t, map[string]string{
				"LANDO_TEST_COMPOSER_EXTRA": ".env.example",
				"LANDO_TEST_COMPOSER_HOOKS": "both",
			})
			stub := readDotenvBlockContract(t)[0].Stub
			dotenv := filepath.Join(fixture.appRoot, ".env")
			writeDotenvFixture(t, dotenv, stub)

			if code := fixture.run(t, "create-project", args...); code != 0 {
				t.Fatalf("create-project exited %d: %s", code, fixture.stderr.String())
			}

			assertFileText(t, dotenv, "extra\n\n"+stub)
			mustEqualStrings(t, fixture.calls(t), calls)
		})
	}
}

func TestCreateProjectPreservesDotenvWithUserContentOrNoExample(t *testing.T) {
	stub := readDotenvBlockContract(t)[0].Stub
	for _, testCase := range []struct {
		name  string
		env   string
		extra string
	}{
		{"user content", stub + "APP_KEY=base64:existing\n", ".env.example"},
		{"no example", stub, ""},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			fixture := newScaffoldFixture(t, map[string]string{"LANDO_TEST_COMPOSER_EXTRA": testCase.extra})
			dotenv := filepath.Join(fixture.appRoot, ".env")
			original := writeDotenvFixture(t, dotenv, testCase.env)

			if code := fixture.run(t, "create-project", "laravel/laravel"); code != 0 {
				t.Fatalf("create-project exited %d: %s", code, fixture.stderr.String())
			}

			assertFileText(t, dotenv, testCase.env)
			if testCase.extra == "" {
				if err := seedDotenvStub(&scaffold{appRoot: fixture.appRoot}); err != nil {
					t.Fatal(err)
				}
				assertFileText(t, dotenv, testCase.env)
			}
			if !os.SameFile(original, statDotenvFixture(t, dotenv)) {
				t.Fatal("create-project replaced an unchanged .env")
			}
		})
	}
}

func TestCreateProjectResumesWithoutReseedingDotenv(t *testing.T) {
	fixture := newScaffoldFixture(t, map[string]string{
		"LANDO_TEST_COMPOSER_EXTRA": ".env.example",
		"LANDO_TEST_COMPOSER_HOOKS": "both",
	})
	stub := readDotenvBlockContract(t)[0].Stub
	dotenv := filepath.Join(fixture.appRoot, ".env")
	writeDotenvFixture(t, dotenv, stub)

	fixture.kill(t, "create-project", "dotenv-seeded", "laravel/laravel")
	mustEqualStrings(t, fixture.calls(t), []string{"create-project"})
	seeded := statDotenvFixture(t, dotenv)
	if code := fixture.run(t, "create-project", "laravel/laravel"); code != 0 {
		t.Fatalf("resume exited %d: %s", code, fixture.stderr.String())
	}

	assertFileText(t, dotenv, "extra\n\n"+stub)
	if !os.SameFile(seeded, statDotenvFixture(t, dotenv)) {
		t.Fatal("resume replaced the seeded .env")
	}
	mustEqualStrings(t, fixture.calls(t), []string{
		"create-project", "run-script post-root-package-install", "install", "run-script post-create-project-cmd",
	})
	fixture.assertNoScaffoldState(t)
}

func TestSeedDotenvStubRejectsInvalidUTF8Example(t *testing.T) {
	s := &scaffold{appRoot: t.TempDir()}
	dotenv := filepath.Join(s.appRoot, ".env")
	stub := "# >>> lando:dotenv >>>\n# <<< lando:dotenv <<<\n"
	original := writeDotenvFixture(t, dotenv, stub)
	if err := os.WriteFile(filepath.Join(s.appRoot, ".env.example"), []byte{0xff, 0xfe}, 0o640); err != nil {
		t.Fatal(err)
	}

	err := seedDotenvStub(s)
	if err == nil || !strings.Contains(err.Error(), ".env.example") {
		t.Fatalf("seedDotenvStub error = %v, want one naming .env.example", err)
	}
	assertFileText(t, dotenv, stub)
	if !os.SameFile(original, statDotenvFixture(t, dotenv)) {
		t.Fatal("rejected seeding replaced .env")
	}
}
