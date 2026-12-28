package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"time"
)

// composerDownloadFailed is Composer's exit status for any failed download
// (Installer::ERROR_TRANSPORT_EXCEPTION).
const composerDownloadFailed = 100

var errComposerDownloadExhausted = errors.New("a download still failed")

// GitHub asks a client it is limiting to wait at least a minute.
var composerDownloadWaits = [...]time.Duration{5 * time.Second, 20 * time.Second, 60 * time.Second}

// Tests replace it to skip the waits.
var composerDownloadSleep = time.Sleep

// composerDownload runs a Composer command that fetches packages and repeats
// it while a download fails for a reason that can pass. Composer keeps what it
// already fetched, so a repeat only fetches the rest.
func (s *scaffold) composerDownload(dir string, args ...string) error {
	return s.retryComposerDownload(dir, args, func() error { return nil })
}

// createComposerProject stages a project template without installing it.
// Composer refuses a target that is not empty, so a repeat starts from a new one.
func (s *scaffold) createComposerProject(args ...string) error {
	return s.retryComposerDownload(s.appRoot, append([]string{"create-project"}, args...), func() error {
		if err := os.RemoveAll(s.stageDir); err != nil {
			return err
		}
		return os.Mkdir(s.stageDir, 0o755)
	})
}

func (s *scaffold) createDrupalProject(constraint string) error {
	return s.createComposerProject("--no-install", "--no-scripts", "--no-plugins", "--no-interaction",
		"drupal/recommended-project:"+constraint, s.stageDir)
}

func (s *scaffold) retryComposerDownload(dir string, args []string, prepareRepeat func() error) error {
	// Composer drops its colors and progress bar when stderr is a pipe.
	if isTerminal(s.streams.stderr) && envValue(s.streams.env, "NO_COLOR") == "" {
		args = append(slices.Clone(args), "--ansi")
	}
	for attempt := 0; ; attempt++ {
		command, err := s.scaffoldCommand(dir, "composer", args...)
		if err != nil {
			return err
		}
		var output outputTail
		command.Stderr = io.MultiWriter(s.streams.stderr, &output)
		err = command.Run()
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != composerDownloadFailed || composerDownloadRefused(string(output)) {
			return err
		}
		if attempt == len(composerDownloadWaits) {
			return fmt.Errorf("%w after %d tries: %w", errComposerDownloadExhausted, attempt+1, err)
		}
		wait := composerDownloadWaits[attempt]
		fmt.Fprintf(s.streams.stderr, "Composer could not finish a download. Trying again in %d seconds (retry %d of %d).\n",
			wait/time.Second, attempt+1, len(composerDownloadWaits))
		composerDownloadSleep(wait)
		if err := prepareRepeat(); err != nil {
			return err
		}
	}
}

// outputTail keeps the end of a command's output, where Composer reports the
// error it exits with.
type outputTail []byte

func (t *outputTail) Write(p []byte) (int, error) {
	const limit = 16 << 10
	*t = append(*t, p...)
	if extra := len(*t) - limit; extra > 0 {
		*t = (*t)[extra:]
	}
	return len(p), nil
}

var composerStyle = regexp.MustCompile("\x1b\\[[0-9;]*[A-Za-z]")

var composerRefusal = regexp.MustCompile(`\(HTTP(/(1\.[01]|[23]))?(401|403|404|410)|Couldnotauthenticateagainst|Invalidcredentialsfor|curlerror60while`)

// composerDownloadRefused reports a failure that waiting cannot fix: missing
// access, a missing file or an untrusted certificate. Composer wraps its error
// at the terminal width, even inside a word, so spacing carries no meaning.
func composerDownloadRefused(output string) bool {
	output = composerStyle.ReplaceAllString(output, "")
	failure := output[strings.LastIndex(output, "\nIn ")+1:]
	return composerRefusal.MatchString(strings.Join(strings.Fields(failure), ""))
}
