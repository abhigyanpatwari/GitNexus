package main

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

func TestTestSuffixInBasePackage(t *testing.T) {
	dir := t.TempDir()
	// The test sorts first. Its package name alone cannot establish whether it is external.
	for file, source := range map[string]string{
		"go.mod":    "module example.org/suffix\n\ngo 1.23\n",
		"a_test.go": "package suffix_test\n",
		"b_test.go": "package suffix_test_test\n",
		"z.go":      "package suffix_test\n",
	} {
		if err := os.WriteFile(filepath.Join(dir, file), []byte(source), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	w, err := collectWorkspace(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(w.byDir) != 1 {
		t.Fatalf("expected one package directory, got %d", len(w.byDir))
	}
	for _, pf := range w.byDir {
		if len(pf.TestFiles) != 1 || filepath.Base(pf.TestFiles[0]) != "a_test.go" ||
			len(pf.XTestFiles) != 1 || filepath.Base(pf.XTestFiles[0]) != "b_test.go" {
			t.Fatalf("wrong test partition: internal %v, external %v", pf.TestFiles, pf.XTestFiles)
		}
	}
}

func TestQuotedModuleAndWorkspacePaths(t *testing.T) {
	if got := parseGoMod(`module "example.org/\x61pp" // quoted`); got != "example.org/app" {
		t.Fatalf("module path %q", got)
	}
	use := parseGoWork("root", `use "./mod\x20dir"
use (
    "./with spaces" // local
    "./nested//dir"
)
`)
	for _, name := range []string{"root/mod dir", "root/with spaces", "root/nested/dir"} {
		if !use[name] {
			t.Errorf("missing %q in %v", name, use)
		}
	}
	if len(use) != 3 {
		t.Errorf("unexpected workspace entries %v", use)
	}
}

func TestRemovedSourceAbortsReport(t *testing.T) {
	dir := t.TempDir()
	for name, source := range map[string]string{
		"go.mod":    "module example.org/readfailure\n\ngo 1.21\n",
		"caller.go": "package fixture\nfunc Caller() { Target() }\n",
		"defs.go":   "package fixture\nfunc Target() {}\n",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(source), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	build := func() ([]byte, error) {
		cmd := exec.Command(filepath.Join(runtime.GOROOT(), "bin", "go"), "build", ".")
		cmd.Dir = dir
		return cmd.CombinedOutput()
	}
	if output, err := build(); err != nil {
		t.Fatalf("build the complete project: %v\n%s", err, output)
	}
	w, err := collectWorkspace(dir)
	if err != nil {
		t.Fatal(err)
	}
	missing := filepath.Join(dir, "defs.go")
	if err := os.Remove(missing); err != nil {
		t.Fatal(err)
	}
	if output, err := build(); err == nil || !bytes.Contains(output, []byte("undefined: Target")) {
		t.Fatalf("build without the target: %v\n%s", err, output)
	}
	var output bytes.Buffer
	err = w.writeReport(false, &output)
	var readError *os.PathError
	if !errors.As(err, &readError) || !errors.Is(err, os.ErrNotExist) || filepath.Clean(readError.Path) != missing {
		t.Fatalf("report should identify the missing source %s, got %v", missing, err)
	}
	if output.Len() != 0 {
		t.Fatalf("wrote %d bytes of an incomplete report", output.Len())
	}
}
