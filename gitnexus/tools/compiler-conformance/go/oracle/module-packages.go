package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"go/importer"
	"go/types"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"time"
)

// Use export data from the same Go command as the oracle. A fixture may supply
// a local module replacement outside its own source tree. No remote module,
// checksum or toolchain downloads are part of the comparison.
type packageListing struct {
	importer     types.Importer
	archives     map[string]string
	errors       map[string]string
	patternError string
}

type listedPackage struct {
	ImportPath string
	Export     string
	Error      *struct{ Err string }
}

// A go.work is one build list, so every listed module must share the same
// importer. Independent modules can legitimately replace the same import path
// with different packages and keep separate importers.
func (w *workspace) packageQuery(u *pkgUnit) (key, dir, workFile string, patterns []string) {
	dir = filepath.Join(w.root, u.moduleDir)
	wf := w.activeWorkFile(u.dirRel)
	if wf == nil {
		return dir, dir, "off", []string{"./..."}
	}
	workDir := filepath.Join(w.root, wf.Dir)
	workFile = filepath.Join(workDir, "go.work")
	if !wf.Use[u.moduleDir] {
		return dir + "\x00" + workFile, dir, workFile, []string{"./..."}
	}
	for mod := range wf.Use {
		patterns = append(patterns, filepath.ToSlash(filepath.Join(w.root, mod, "...")))
	}
	sort.Strings(patterns)
	return workFile, workDir, workFile, patterns
}

func (w *workspace) listModulePackages(dir, workFile string, patterns []string, useGOPATH bool) (*packageListing, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	goBin := filepath.Join(runtime.GOROOT(), "bin", "go")
	if runtime.GOOS == "windows" {
		goBin += ".exe"
	}
	args := []string{"list", "-e", "-deps", "-test", "-export", "-json=ImportPath,Export,Error"}
	mode := "on"
	if useGOPATH {
		mode = "off"
	} else {
		args = append(args, "-mod=readonly")
	}
	cmd := exec.CommandContext(ctx, goBin, append(args, patterns...)...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GOPROXY=off", "GONOPROXY=none", "GOSUMDB=off", "GOTOOLCHAIN=local", "GOFLAGS=", "GOWORK="+workFile, "GO111MODULE="+mode)
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("go list: %w", err)
	}
	list := &packageListing{archives: map[string]string{}, errors: map[string]string{}}
	decoder := json.NewDecoder(bytes.NewReader(out))
	for {
		var p listedPackage
		err := decoder.Decode(&p)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, err
		}
		list.record(p)
	}
	list.importer = importer.ForCompiler(w.fset, "gc", func(path string) (io.ReadCloser, error) {
		archive := list.archives[path]
		if archive == "" {
			return nil, fmt.Errorf("go list returned no export data for %s", path)
		}
		return os.Open(archive)
	})
	return list, nil
}

func (l *packageListing) record(p listedPackage) {
	if p.Export != "" {
		l.archives[p.ImportPath] = p.Export
	}
	if p.Error == nil {
		return
	}
	l.errors[p.ImportPath] = p.Error.Err
	if p.ImportPath == "./..." {
		l.patternError = p.Error.Err
	}
}

func (w *workspace) importExternal(u *pkgUnit, path string) (*types.Package, error) {
	key, dir, workFile, patterns := w.packageQuery(u)
	list := w.packageLists[key]
	if list == nil {
		var err error
		useGOPATH := workFile == "off" && w.languageVersion(u.moduleDir) == ""
		list, err = w.listModulePackages(dir, workFile, patterns, useGOPATH)
		if err != nil {
			return nil, err
		}
		w.packageLists[key] = list
	}
	if msg := list.errors[path]; msg != "" {
		return nil, errors.New(msg)
	}
	if list.patternError != "" {
		return nil, errors.New(list.patternError)
	}
	return list.importer.Import(path)
}
