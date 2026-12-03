package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"go/ast"
	"go/build"
	"go/importer"
	"go/parser"
	"go/scanner"
	"go/token"
	"go/types"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

type SourceLocation struct {
	File   string `json:"file"`
	Line   int    `json:"line"`
	Column int    `json:"column"`
}

type Diagnostic struct {
	File     string `json:"file"`
	Line     int    `json:"line"`
	Column   int    `json:"column"`
	Code     string `json:"code"`
	Message  string `json:"message"`
	Category string `json:"category"`
}

type Declaration struct {
	ID         string `json:"id"`
	Kind       string `json:"kind"` // Struct | Interface | Function | Method | Property
	Name       string `json:"name"`
	Package    string `json:"package"`
	OwnerID    string `json:"ownerId,omitempty"`
	OwnerName  string `json:"ownerName,omitempty"`
	File       string `json:"file"`
	Line       int    `json:"line"`
	Column     int    `json:"column"`
	EndLine    int    `json:"endLine"`
	EndColumn  int    `json:"endColumn"`
	IsExported bool   `json:"isExported"`
	IsTest     bool   `json:"isTest,omitempty"`
	Receiver   string `json:"receiver,omitempty"` // "" | "value" | "pointer"
}

type Site struct {
	File        string `json:"file"`
	Start       string `json:"start"`
	End         string `json:"end"`
	Status      string `json:"status"` // "resolved" | "ambiguous" | "unresolved"
	Target      string `json:"target,omitempty"`
	Description string `json:"description,omitempty"`
	Kind        string `json:"kind,omitempty"`   // "call" | "constructor"
	Caller      string `json:"caller,omitempty"` // caller declaration id if inside func/method
}

type Edge struct {
	From string `json:"from"`
	To   string `json:"to"`
	Kind string `json:"kind,omitempty"`
}

type HeritageEdge struct {
	From              string `json:"from"`
	To                string `json:"to"`
	Kind              string `json:"kind"` // EXTENDS | IMPLEMENTS
	Reason            string `json:"reason"`
	ImplementsValue   bool   `json:"implementsValue"`
	ImplementsPointer bool   `json:"implementsPointer"`
}

type MethodImplEdge struct {
	From      string `json:"from"` // concrete Method id
	To        string `json:"to"`   // interface Method id
	StructID  string `json:"structId"`
	Interface string `json:"interfaceId"`
}

type AccessEdge struct {
	From       string `json:"from"`       // caller Function/Method id
	To         string `json:"to"`         // Property id or Struct.Field key
	OwnerID    string `json:"ownerId"`    // owning Struct id
	FieldName  string `json:"fieldName"`  // struct field name
	AccessKind string `json:"accessKind"` // "read" | "write"
	File       string `json:"file"`
	Start      string `json:"start"`
	End        string `json:"end"`
}

type ImportEdge struct {
	From  string `json:"from"` // importing file (relative)
	To    string `json:"to"`   // target file (relative)
	Blank bool   `json:"blank,omitempty"`
}

type Report struct {
	Producer     string           `json:"producer"`
	Root         string           `json:"root"`
	Modules      []ModuleInfo     `json:"modules"`
	Diagnostics  []Diagnostic     `json:"diagnostics"`
	Declarations []*Declaration   `json:"declarations"`
	Sites        []Site           `json:"sites"`
	Edges        []Edge           `json:"edges"`
	Heritage     []HeritageEdge   `json:"heritage"`
	MethodImpls  []MethodImplEdge `json:"methodImpls"`
	Imports      []ImportEdge     `json:"imports"`
	Accesses     []AccessEdge     `json:"accesses"`
}

type ModuleInfo struct {
	Dir        string `json:"dir"`
	ModulePath string `json:"modulePath"`
}

type WorkFile struct {
	Dir string
	Use map[string]bool // repo-relative module dirs
}

type pkgFiles struct {
	DirRel     string
	PkgName    string
	ImportPath string
	ModuleDir  string // "" if GOPATH / no ancestor go.mod
	GoFiles    []string
	TestFiles  []string // internal tests (same package name)
	XTestFiles []string // external tests (_test package)
}

type pkgUnit struct {
	id         string
	importPath string
	dirRel     string
	moduleDir  string
	isTest     bool
	isXTest    bool
	files      []string
	astFiles   []*ast.File
	pkg        *types.Package
	info       *types.Info
	checking   bool
	checked    bool
}

type workspace struct {
	root        string
	fset        *token.FileSet
	fileBytes   map[string][]byte // abs/slash normalized -> bytes
	fileRel     map[string]string // token.File name -> fixture-relative slash path
	modules     []ModuleInfo      // sorted longest dir first
	workFiles   []WorkFile        // sorted longest dir first
	byImport    map[string][]*pkgUnit
	byDir       map[string]*pkgFiles
	allUnits    []*pkgUnit
	stdlibImp   types.Importer
	stdlibCache map[string]*types.Package
	diagnostics []Diagnostic
	diagSeen    map[string]bool

	declByPos    map[token.Pos]*Declaration
	declByObjLoc map[string]*Declaration
	declarations []*Declaration
	ifaceDecls   []*ifaceRecord
	structDecls  []*structRecord
	funcAstByPos map[token.Pos]funcAstInfo
}

type funcAstInfo struct {
	file  *ast.File
	unit  *pkgUnit
	ftype *ast.FuncType
}

type ifaceRecord struct {
	decl      *Declaration
	named     *types.Named
	ifaceType *types.Interface
	methods   map[token.Pos]*Declaration
}

type structRecord struct {
	decl     *Declaration
	named    *types.Named
	unit     *pkgUnit
	embedded map[string]string // targetTypeDeclID -> kind ("EXTENDS"|"IMPLEMENTS")
}

func normSlash(p string) string {
	return filepath.ToSlash(filepath.Clean(p))
}

func parseGoMod(content string) string {
	for _, line := range strings.Split(content, "\n") {
		if idx := strings.Index(line, "//"); idx >= 0 {
			line = line[:idx]
		}
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "module") {
			continue
		}
		rest := strings.TrimSpace(strings.TrimPrefix(line, "module"))
		if rest == "" {
			continue
		}
		if len(rest) >= 2 && ((rest[0] == '"' && rest[len(rest)-1] == '"') || (rest[0] == '`' && rest[len(rest)-1] == '`')) {
			return rest[1 : len(rest)-1]
		}
		fields := strings.Fields(rest)
		if len(fields) > 0 {
			return unquoteToken(fields[0])
		}
	}
	return ""
}

func unquoteToken(s string) string {
	if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '`' && s[len(s)-1] == '`')) {
		return s[1 : len(s)-1]
	}
	return s
}

func parseGoWork(workDir string, content string) map[string]bool {
	use := map[string]bool{}
	inBlock := false
	for _, raw := range strings.Split(content, "\n") {
		if idx := strings.Index(raw, "//"); idx >= 0 {
			raw = raw[:idx]
		}
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		if inBlock {
			if strings.HasPrefix(line, ")") {
				inBlock = false
				continue
			}
			for _, tok := range strings.Fields(line) {
				cleaned := normSlash(filepath.Join(workDir, unquoteToken(tok)))
				if cleaned == "." {
					cleaned = ""
				}
				use[cleaned] = true
			}
			continue
		}
		if strings.HasPrefix(line, "use") {
			rest := strings.TrimSpace(strings.TrimPrefix(line, "use"))
			if strings.HasPrefix(rest, "(") {
				inBlock = true
				after := strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(rest, "("), ")"))
				if after != "" {
					cleaned := normSlash(filepath.Join(workDir, unquoteToken(after)))
					if cleaned == "." {
						cleaned = ""
					}
					use[cleaned] = true
				}
				if strings.Contains(rest, ")") {
					inBlock = false
				}
				continue
			}
			fields := strings.Fields(rest)
			if len(fields) > 0 {
				cleaned := normSlash(filepath.Join(workDir, unquoteToken(fields[0])))
				if cleaned == "." {
					cleaned = ""
				}
				use[cleaned] = true
			}
		}
	}
	return use
}

func (w *workspace) utf16Loc(pos token.Pos) (fileRel string, line int, colUTF16 int) {
	if !pos.IsValid() {
		return "", 0, 0
	}
	tf := w.fset.File(pos)
	if tf == nil {
		return "", 0, 0
	}
	rel := w.fileRel[tf.Name()]
	if rel == "" {
		rel = normSlash(tf.Name())
	}
	p := tf.Position(pos)
	line = p.Line
	content, ok := w.fileBytes[tf.Name()]
	if !ok {
		return rel, line, p.Column - 1
	}
	offset := tf.Offset(pos)
	lineStart := tf.Offset(tf.LineStart(line))
	if offset < lineStart {
		offset = lineStart
	}
	if offset > len(content) {
		offset = len(content)
	}
	slice := content[lineStart:offset]
	cols := 0
	for len(slice) > 0 {
		r, size := utf8.DecodeRune(slice)
		slice = slice[size:]
		n := utf16.RuneLen(r)
		if n < 0 {
			n = 1
		}
		cols += n
	}
	return rel, line, cols
}

func (w *workspace) addDiagnostic(file string, line, colUTF16 int, code, msg, category string) {
	key := fmt.Sprintf("%s#%d:%d|%s|%s", file, line, colUTF16, code, msg)
	if w.diagSeen[key] {
		return
	}
	w.diagSeen[key] = true
	w.diagnostics = append(w.diagnostics, Diagnostic{
		File:     file,
		Line:     line,
		Column:   colUTF16,
		Code:     code,
		Message:  msg,
		Category: category,
	})
}

func (w *workspace) nearestModuleDir(dirRel string) (string, string) {
	for _, m := range w.modules {
		if m.Dir == "" {
			return "", m.ModulePath
		}
		if dirRel == m.Dir || strings.HasPrefix(dirRel, m.Dir+"/") {
			return m.Dir, m.ModulePath
		}
	}
	return "", ""
}

func (w *workspace) activeWorkFile(dirRel string) *WorkFile {
	for i := range w.workFiles {
		wf := &w.workFiles[i]
		if wf.Dir == "" || dirRel == wf.Dir || strings.HasPrefix(dirRel, wf.Dir+"/") {
			return wf
		}
	}
	return nil
}

func (w *workspace) canImportUnit(importerModDir, importerDirRel string, target *pkgUnit) bool {
	if importerModDir == "" && target.moduleDir == "" {
		// GOPATH mode can import other GOPATH subdirs
		return true
	}
	if importerModDir == target.moduleDir && importerModDir != "" {
		return true
	}
	wf := w.activeWorkFile(importerDirRel)
	if wf != nil {
		targetKey := target.moduleDir
		importerKey := importerModDir
		if importerModDir == "" {
			importerKey = "."
		}
		_ = importerKey
		if wf.Use[targetKey] && (importerModDir == "" || wf.Use[importerModDir]) {
			return true
		}
	}
	return false
}

func isStdlibPath(importPath string) bool {
	goroot := os.Getenv("GOROOT")
	if goroot == "" {
		goroot = runtime.GOROOT()
	}
	if goroot == "" {
		return !strings.Contains(firstSegment(importPath), ".")
	}
	candidate := filepath.Join(goroot, "src", filepath.FromSlash(importPath))
	st, err := os.Stat(candidate)
	return err == nil && st.IsDir()
}

func firstSegment(p string) string {
	if i := strings.IndexByte(p, '/'); i >= 0 {
		return p[:i]
	}
	return p
}

func (w *workspace) checkUnit(u *pkgUnit) (*types.Package, error) {
	if u.checked {
		return u.pkg, nil
	}
	if u.checking {
		return nil, fmt.Errorf("import cycle involving %s", u.importPath)
	}
	u.checking = true
	defer func() { u.checking = false }()

	var parsed []*ast.File
	for _, abs := range u.files {
		src, err := os.ReadFile(abs)
		if err != nil {
			return nil, err
		}
		w.fileBytes[normSlash(abs)] = src
		af, err := parser.ParseFile(w.fset, normSlash(abs), src, parser.ParseComments)
		if err != nil {
			if errList, ok := err.(scanner.ErrorList); ok {
				for _, e := range errList {
					f := w.fileRel[normSlash(abs)]
					col := utf8ColToUTF16(src, e.Pos.Line, e.Pos.Column-1)
					w.addDiagnostic(f, e.Pos.Line, col, "parse", e.Msg, "error")
				}
			} else {
				f := w.fileRel[normSlash(abs)]
				w.addDiagnostic(f, 1, 0, "parse", err.Error(), "error")
			}
		}
		if af != nil {
			parsed = append(parsed, af)
		}
	}
	u.astFiles = parsed

	u.info = &types.Info{
		Types:      make(map[ast.Expr]types.TypeAndValue),
		Defs:       make(map[*ast.Ident]types.Object),
		Uses:       make(map[*ast.Ident]types.Object),
		Selections: make(map[*ast.SelectorExpr]*types.Selection),
		Instances:  make(map[*ast.Ident]types.Instance),
		Scopes:     make(map[ast.Node]*types.Scope),
	}

	imp := importerFunc(func(path string) (*types.Package, error) {
		if path == "unsafe" {
			return types.Unsafe, nil
		}
		if u.isXTest && path == u.importPath {
			for _, cand := range w.byImport[path] {
				if !cand.isXTest && !cand.isTest {
					return w.checkUnit(cand)
				}
			}
		}
		if cands, ok := w.byImport[path]; ok {
			var matches []*types.Package
			for _, cand := range cands {
				if cand.isTest || cand.isXTest {
					continue
				}
				if w.canImportUnit(u.moduleDir, u.dirRel, cand) {
					pkg, err := w.checkUnit(cand)
					if pkg != nil {
						matches = append(matches, pkg)
					} else if err != nil {
						return nil, err
					}
				}
			}
			if len(matches) == 1 {
				return matches[0], nil
			}
			if len(matches) > 1 {
				return nil, fmt.Errorf("ambiguous local package import %q", path)
			}
		}
		if cached, ok := w.stdlibCache[path]; ok {
			return cached, nil
		}
		if !isStdlibPath(path) {
			return nil, fmt.Errorf("could not import %s (external package not available offline)", path)
		}
		pkg, err := w.stdlibImp.Import(path)
		if err != nil {
			// Fallback to source importer if default importer failed
			srcImp := importer.ForCompiler(w.fset, "source", nil)
			pkg2, err2 := srcImp.Import(path)
			if err2 == nil {
				w.stdlibCache[path] = pkg2
				return pkg2, nil
			}
			return nil, err
		}
		w.stdlibCache[path] = pkg
		return pkg, nil
	})

	pkgPath := u.importPath
	if u.isXTest {
		pkgPath = u.importPath + "_test"
	}

	conf := types.Config{
		Importer: imp,
		Error: func(err error) {
			if te, ok := err.(types.Error); ok {
				f, l, c := w.utf16Loc(te.Pos)
				code := "typecheck"
				if te.Soft {
					code = "typecheck-soft"
				}
				w.addDiagnostic(f, l, c, code, te.Msg, "error")
			} else {
				w.addDiagnostic(u.dirRel, 1, 0, "typecheck", err.Error(), "error")
			}
		},
	}

	pkg, _ := conf.Check(pkgPath, w.fset, parsed, u.info)
	u.pkg = pkg
	u.checked = true
	return pkg, nil
}

type importerFunc func(path string) (*types.Package, error)

func (f importerFunc) Import(path string) (*types.Package, error) {
	return f(path)
}

func utf8ColToUTF16(content []byte, line1Based int, col0BasedBytes int) int {
	lines := strings.SplitAfter(string(content), "\n")
	if line1Based < 1 || line1Based > len(lines) {
		if col0BasedBytes < 0 {
			return 0
		}
		return col0BasedBytes
	}
	lineStr := lines[line1Based-1]
	if col0BasedBytes < 0 {
		return 0
	}
	if col0BasedBytes > len(lineStr) {
		col0BasedBytes = len(lineStr)
	}
	return len(utf16.Encode([]rune(lineStr[:col0BasedBytes])))
}

func baseNamed(t types.Type) *types.Named {
	for {
		if ptr, ok := t.(*types.Pointer); ok {
			t = ptr.Elem()
			continue
		}
		break
	}
	if named, ok := t.(*types.Named); ok {
		return named.Origin()
	}
	return nil
}

func exprNamedType(info *types.Info, expr ast.Expr) *types.Named {
	if expr == nil || info == nil {
		return nil
	}
	// Strip pointer / generic index if looking at type AST node directly
	switch e := expr.(type) {
	case *ast.StarExpr:
		return exprNamedType(info, e.X)
	case *ast.IndexExpr:
		if n := exprNamedType(info, e.X); n != nil {
			return n
		}
	case *ast.IndexListExpr:
		if n := exprNamedType(info, e.X); n != nil {
			return n
		}
	}
	if tv, ok := info.Types[expr]; ok && tv.Type != nil {
		return baseNamed(tv.Type)
	}
	switch e := expr.(type) {
	case *ast.Ident:
		if obj := info.Uses[e]; obj != nil {
			return baseNamed(obj.Type())
		}
	case *ast.SelectorExpr:
		if obj := info.Uses[e.Sel]; obj != nil {
			return baseNamed(obj.Type())
		}
	}
	return nil
}

func collectWorkspace(root string) (*workspace, error) {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	w := &workspace{
		root:         normSlash(absRoot),
		fset:         token.NewFileSet(),
		fileBytes:    map[string][]byte{},
		fileRel:      map[string]string{},
		byImport:     map[string][]*pkgUnit{},
		byDir:        map[string]*pkgFiles{},
		stdlibCache:  map[string]*types.Package{},
		diagSeen:     map[string]bool{},
		declByPos:    map[token.Pos]*Declaration{},
		declByObjLoc: map[string]*Declaration{},
		funcAstByPos: map[token.Pos]funcAstInfo{},
	}
	w.stdlibImp = importer.Default()

	var goMods []ModuleInfo
	var goWorks []WorkFile
	dirFiles := map[string][]string{}

	err = filepath.WalkDir(absRoot, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		name := d.Name()
		if d.IsDir() {
			if name == ".git" || name == "node_modules" || name == "vendor" || (name != "." && strings.HasPrefix(name, ".")) {
				return filepath.SkipDir
			}
			return nil
		}
		relRaw, _ := filepath.Rel(absRoot, p)
		rel := normSlash(relRaw)
		dirRel := normSlash(filepath.Dir(relRaw))
		if dirRel == "." {
			dirRel = ""
		}

		if name == "go.mod" {
			data, rerr := os.ReadFile(p)
			if rerr == nil {
				modPath := parseGoMod(string(data))
				if modPath != "" {
					goMods = append(goMods, ModuleInfo{Dir: dirRel, ModulePath: modPath})
				}
			}
			return nil
		}
		if name == "go.work" {
			data, rerr := os.ReadFile(p)
			if rerr == nil {
				goWorks = append(goWorks, WorkFile{Dir: dirRel, Use: parseGoWork(dirRel, string(data))})
			}
			return nil
		}
		if strings.HasSuffix(name, ".go") {
			w.fileRel[normSlash(p)] = rel
			dirFiles[dirRel] = append(dirFiles[dirRel], normSlash(p))
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	sort.Slice(goMods, func(i, j int) bool {
		if len(goMods[i].Dir) != len(goMods[j].Dir) {
			return len(goMods[i].Dir) > len(goMods[j].Dir)
		}
		return goMods[i].Dir < goMods[j].Dir
	})
	sort.Slice(goWorks, func(i, j int) bool {
		if len(goWorks[i].Dir) != len(goWorks[j].Dir) {
			return len(goWorks[i].Dir) > len(goWorks[j].Dir)
		}
		return goWorks[i].Dir < goWorks[j].Dir
	})
	w.modules = goMods
	w.workFiles = goWorks

	var dirs []string
	for d := range dirFiles {
		dirs = append(dirs, d)
	}
	sort.Strings(dirs)

	buildCtx := build.Default
	for _, dirRel := range dirs {
		files := dirFiles[dirRel]
		sort.Strings(files)

		modDir, modPath := w.nearestModuleDir(dirRel)
		importPath := dirRel
		if modPath != "" {
			if dirRel == modDir {
				importPath = modPath
			} else if modDir == "" {
				importPath = modPath + "/" + dirRel
			} else {
				importPath = modPath + "/" + strings.TrimPrefix(dirRel, modDir+"/")
			}
		} else if importPath == "" {
			importPath = "."
		}

		pf := &pkgFiles{
			DirRel:     dirRel,
			ImportPath: importPath,
			ModuleDir:  modDir,
		}
		for _, abs := range files {
			absDir := filepath.Dir(filepath.FromSlash(abs))
			base := filepath.Base(abs)
			match, merr := buildCtx.MatchFile(absDir, base)
			if merr == nil && !match {
				continue
			}
			f, _ := parser.ParseFile(token.NewFileSet(), abs, nil, parser.PackageClauseOnly)
			if f == nil || f.Name == nil {
				continue
			}
			pkgName := f.Name.Name
			if strings.HasSuffix(base, "_test.go") {
				if strings.HasSuffix(pkgName, "_test") {
					pf.XTestFiles = append(pf.XTestFiles, abs)
				} else {
					if pf.PkgName == "" {
						pf.PkgName = pkgName
					}
					pf.TestFiles = append(pf.TestFiles, abs)
				}
			} else {
				if pf.PkgName == "" {
					pf.PkgName = pkgName
				}
				pf.GoFiles = append(pf.GoFiles, abs)
			}
		}
		if len(pf.GoFiles) == 0 && len(pf.TestFiles) == 0 && len(pf.XTestFiles) == 0 {
			continue
		}
		w.byDir[dirRel] = pf

		if len(pf.GoFiles) > 0 {
			u := &pkgUnit{
				id:         dirRel + ":" + pf.ImportPath,
				importPath: pf.ImportPath,
				dirRel:     dirRel,
				moduleDir:  pf.ModuleDir,
				files:      pf.GoFiles,
			}
			w.byImport[pf.ImportPath] = append(w.byImport[pf.ImportPath], u)
			w.allUnits = append(w.allUnits, u)
		}
		if len(pf.TestFiles) > 0 {
			combined := append(append([]string{}, pf.GoFiles...), pf.TestFiles...)
			u := &pkgUnit{
				id:         dirRel + ":" + pf.ImportPath + "[test]",
				importPath: pf.ImportPath,
				dirRel:     dirRel,
				moduleDir:  pf.ModuleDir,
				isTest:     true,
				files:      combined,
			}
			w.allUnits = append(w.allUnits, u)
		}
		if len(pf.XTestFiles) > 0 {
			u := &pkgUnit{
				id:         dirRel + ":" + pf.ImportPath + "[xtest]",
				importPath: pf.ImportPath,
				dirRel:     dirRel,
				moduleDir:  pf.ModuleDir,
				isXTest:    true,
				files:      pf.XTestFiles,
			}
			w.allUnits = append(w.allUnits, u)
		}
	}

	return w, nil
}

func declKey(file string, line, col int) string {
	return fmt.Sprintf("%s#%d:%d", file, line, col)
}

func (w *workspace) registerDecl(objPos token.Pos, d *Declaration) {
	w.declByPos[objPos] = d
	f, l, c := w.utf16Loc(objPos)
	w.declByObjLoc[declKey(f, l, c)] = d
}

func (w *workspace) lookupDecl(pos token.Pos) *Declaration {
	if !pos.IsValid() {
		return nil
	}
	if d := w.declByPos[pos]; d != nil {
		return d
	}
	f, l, c := w.utf16Loc(pos)
	return w.declByObjLoc[declKey(f, l, c)]
}

func (w *workspace) indexDeclarations() {
	seenID := map[string]bool{}
	for _, u := range w.allUnits {
		if u.isTest {
			// Skip duplicate GoFiles declarations from augmented internal test unit;
			// record only declarations originating in *_test.go files for u.isTest.
		}
		for _, af := range u.astFiles {
			tf := w.fset.File(af.Pos())
			if tf == nil {
				continue
			}
			fileRel := w.fileRel[tf.Name()]
			isTestFile := strings.HasSuffix(fileRel, "_test.go")
			if u.isTest && !isTestFile {
				continue
			}

			for _, decl := range af.Decls {
				switch d := decl.(type) {
				case *ast.GenDecl:
					if d.Tok != token.TYPE {
						continue
					}
					for _, spec := range d.Specs {
						ts, ok := spec.(*ast.TypeSpec)
						if !ok || ts.Name == nil {
							continue
						}
						if ts.Assign.IsValid() {
							// Type alias `type X = Y` is not emitted as Struct/Interface in GitNexus Go
							continue
						}
						kind := ""
						switch ts.Type.(type) {
						case *ast.StructType:
							kind = "Struct"
						case *ast.InterfaceType:
							kind = "Interface"
						default:
							continue
						}
						sf, sl, sc := w.utf16Loc(ts.Name.Pos())
						_, el, ec := w.utf16Loc(ts.End())
						id := declKey(sf, sl, sc)
						if seenID[id] {
							continue
						}
						seenID[id] = true

						var named *types.Named
						if obj := u.info.Defs[ts.Name]; obj != nil {
							if n, ok := obj.Type().(*types.Named); ok {
								named = n.Origin()
							}
						}

						td := &Declaration{
							ID:         id,
							Kind:       kind,
							Name:       ts.Name.Name,
							Package:    u.importPath,
							File:       sf,
							Line:       sl,
							Column:     sc,
							EndLine:    el,
							EndColumn:  ec,
							IsExported: ast.IsExported(ts.Name.Name),
							IsTest:     isTestFile,
						}
						w.declarations = append(w.declarations, td)
						w.registerDecl(ts.Name.Pos(), td)

						if st, ok := ts.Type.(*ast.StructType); ok {
							emb := map[string]string{}
							if st.Fields != nil {
								for _, f := range st.Fields.List {
									if len(f.Names) == 0 {
										// Embedded field
										if target := exprNamedType(u.info, f.Type); target != nil && target.Obj() != nil {
											if tgtDecl := w.lookupDecl(target.Obj().Pos()); tgtDecl != nil {
												ek := "EXTENDS"
												if _, isIface := target.Underlying().(*types.Interface); isIface {
													ek = "IMPLEMENTS"
												}
												emb[tgtDecl.ID] = ek
											}
										}
										continue
									}
									for _, fn := range f.Names {
										pf, pl, pc := w.utf16Loc(fn.Pos())
										_, pel, pec := w.utf16Loc(f.End())
										pid := declKey(pf, pl, pc)
										if !seenID[pid] {
											seenID[pid] = true
											pd := &Declaration{
												ID:         pid,
												Kind:       "Property",
												Name:       fn.Name,
												Package:    u.importPath,
												OwnerID:    td.ID,
												OwnerName:  td.Name,
												File:       pf,
												Line:       pl,
												Column:     pc,
												EndLine:    pel,
												EndColumn:  pec,
												IsExported: ast.IsExported(fn.Name),
												IsTest:     isTestFile,
											}
											w.declarations = append(w.declarations, pd)
											w.registerDecl(fn.Pos(), pd)
										}
									}
								}
							}
							if named != nil {
								w.structDecls = append(w.structDecls, &structRecord{
									decl:     td,
									named:    named,
									unit:     u,
									embedded: emb,
								})
							}
						} else if it, ok := ts.Type.(*ast.InterfaceType); ok {
							ifaceMethods := map[token.Pos]*Declaration{}
							var ifaceT *types.Interface
							if named != nil {
								if under, ok := named.Underlying().(*types.Interface); ok {
									ifaceT = under
								}
							}
							if it.Methods != nil {
								for _, f := range it.Methods.List {
									if len(f.Names) == 0 {
										continue
									}
									mn := f.Names[0]
									mf, ml, mc := w.utf16Loc(mn.Pos())
									_, mel, mec := w.utf16Loc(f.End())
									mid := declKey(mf, ml, mc)
									if !seenID[mid] {
										seenID[mid] = true
										md := &Declaration{
											ID:         mid,
											Kind:       "Method",
											Name:       mn.Name,
											Package:    u.importPath,
											OwnerID:    td.ID,
											OwnerName:  td.Name,
											File:       mf,
											Line:       ml,
											Column:     mc,
											EndLine:    mel,
											EndColumn:  mec,
											IsExported: ast.IsExported(mn.Name),
											IsTest:     isTestFile,
										}
										w.declarations = append(w.declarations, md)
										w.registerDecl(mn.Pos(), md)
										ifaceMethods[mn.Pos()] = md
										if ft, ok := f.Type.(*ast.FuncType); ok {
											w.funcAstByPos[mn.Pos()] = funcAstInfo{file: af, unit: u, ftype: ft}
										}
									}
								}
							}
							if named != nil && ifaceT != nil {
								w.ifaceDecls = append(w.ifaceDecls, &ifaceRecord{
									decl:      td,
									named:     named,
									ifaceType: ifaceT,
									methods:   ifaceMethods,
								})
							}
						}
					}

				case *ast.FuncDecl:
					if d.Name == nil {
						continue
					}
					if d.Type != nil {
						w.funcAstByPos[d.Name.Pos()] = funcAstInfo{file: af, unit: u, ftype: d.Type}
					}
					ff, fl, fc := w.utf16Loc(d.Pos())
					_, fel, fec := w.utf16Loc(d.End())
					id := declKey(ff, fl, fc)
					if seenID[id] {
						continue
					}
					seenID[id] = true

					kind := "Function"
					ownerID := ""
					ownerName := ""
					recvKind := ""
					if d.Recv != nil && len(d.Recv.List) > 0 {
						kind = "Method"
						rt := d.Recv.List[0].Type
						if _, isPtr := rt.(*ast.StarExpr); isPtr {
							recvKind = "pointer"
						} else {
							recvKind = "value"
						}
						if target := exprNamedType(u.info, rt); target != nil && target.Obj() != nil {
							ownerName = target.Obj().Name()
							if ownerDecl := w.lookupDecl(target.Obj().Pos()); ownerDecl != nil {
								ownerID = ownerDecl.ID
							}
						}
					}
					fd := &Declaration{
						ID:         id,
						Kind:       kind,
						Name:       d.Name.Name,
						Package:    u.importPath,
						OwnerID:    ownerID,
						OwnerName:  ownerName,
						File:       ff,
						Line:       fl,
						Column:     fc,
						EndLine:    fel,
						EndColumn:  fec,
						IsExported: ast.IsExported(d.Name.Name),
						IsTest:     isTestFile,
						Receiver:   recvKind,
					}
					w.declarations = append(w.declarations, fd)
					w.registerDecl(d.Name.Pos(), fd)
				}
			}
		}
	}

	// Second pass: fill struct embedded targets and Method ownerIDs if a method or struct
	// appeared earlier in file/package iteration order than its target TypeSpec.
	structByID := map[string]*structRecord{}
	for _, sr := range w.structDecls {
		structByID[sr.decl.ID] = sr
	}
	for _, u := range w.allUnits {
		for _, af := range u.astFiles {
			tf := w.fset.File(af.Pos())
			if tf == nil {
				continue
			}
			for _, decl := range af.Decls {
				switch d := decl.(type) {
				case *ast.GenDecl:
					if d.Tok != token.TYPE {
						continue
					}
					for _, spec := range d.Specs {
						ts, ok := spec.(*ast.TypeSpec)
						if !ok || ts.Name == nil {
							continue
						}
						td := w.lookupDecl(ts.Name.Pos())
						if td == nil {
							continue
						}
						if st, ok := ts.Type.(*ast.StructType); ok && st.Fields != nil {
							sr := structByID[td.ID]
							if sr == nil {
								continue
							}
							for _, f := range st.Fields.List {
								if len(f.Names) != 0 {
									continue
								}
								if target := exprNamedType(u.info, f.Type); target != nil && target.Obj() != nil {
									if tgtDecl := w.lookupDecl(target.Obj().Pos()); tgtDecl != nil {
										ek := "EXTENDS"
										if _, isIface := target.Underlying().(*types.Interface); isIface {
											ek = "IMPLEMENTS"
										}
										sr.embedded[tgtDecl.ID] = ek
									}
								}
							}
						}
					}
				case *ast.FuncDecl:
					if d.Name == nil || d.Recv == nil || len(d.Recv.List) == 0 {
						continue
					}
					fd := w.lookupDecl(d.Name.Pos())
					if fd == nil || fd.OwnerID != "" {
						continue
					}
					if target := exprNamedType(u.info, d.Recv.List[0].Type); target != nil && target.Obj() != nil {
						fd.OwnerName = target.Obj().Name()
						if ownerDecl := w.lookupDecl(target.Obj().Pos()); ownerDecl != nil {
							fd.OwnerID = ownerDecl.ID
						}
					}
				}
			}
		}
	}
}

func collectLHSWrittenSelectors(stmt ast.Stmt) map[*ast.SelectorExpr]bool {
	res := map[*ast.SelectorExpr]bool{}
	mark := func(e ast.Expr) {
		if sel, ok := ast.Unparen(e).(*ast.SelectorExpr); ok {
			res[sel] = true
		}
	}
	switch s := stmt.(type) {
	case *ast.AssignStmt:
		for _, lhs := range s.Lhs {
			mark(lhs)
		}
	case *ast.IncDecStmt:
		mark(s.X)
	}
	return res
}

func (w *workspace) buildReport() Report {
	w.indexDeclarations()

	var sites []Site
	var edges []Edge
	var imports []ImportEdge
	var accesses []AccessEdge
	var heritage []HeritageEdge
	var methodImpls []MethodImplEdge

	edgeSeen := map[string]bool{}
	addEdge := func(from, to, kind string) {
		k := from + "|" + to + "|" + kind
		if edgeSeen[k] {
			return
		}
		edgeSeen[k] = true
		edges = append(edges, Edge{From: from, To: to, Kind: kind})
	}

	importSeen := map[string]bool{}
	addImport := func(fromFile, toFile string, blank bool) {
		k := fmt.Sprintf("%s->%s|%v", fromFile, toFile, blank)
		if importSeen[k] {
			return
		}
		importSeen[k] = true
		imports = append(imports, ImportEdge{From: fromFile, To: toFile, Blank: blank})
	}

	accessSeen := map[string]bool{}
	addAccess := func(a AccessEdge) {
		k := a.File + "#" + a.Start + ".." + a.End + "|" + a.To + "|" + a.AccessKind
		if accessSeen[k] {
			return
		}
		accessSeen[k] = true
		accesses = append(accesses, a)
	}

	// Heritage + structural interface satisfaction
	heritageSeen := map[string]bool{}
	addHeritage := func(h HeritageEdge) {
		k := h.From + "|" + h.To + "|" + h.Kind
		if heritageSeen[k] {
			return
		}
		heritageSeen[k] = true
		heritage = append(heritage, h)
	}

	for _, sr := range w.structDecls {
		for tgtID, ek := range sr.embedded {
			addHeritage(HeritageEdge{
				From:   sr.decl.ID,
				To:     tgtID,
				Kind:   ek,
				Reason: "embedded",
			})
		}
	}

	// Embedded interfaces inside interfaces
	for _, u := range w.allUnits {
		for _, af := range u.astFiles {
			for _, decl := range af.Decls {
				gd, ok := decl.(*ast.GenDecl)
				if !ok || gd.Tok != token.TYPE {
					continue
				}
				for _, spec := range gd.Specs {
					ts, ok := spec.(*ast.TypeSpec)
					if !ok || ts.Name == nil {
						continue
					}
					it, ok := ts.Type.(*ast.InterfaceType)
					if !ok || it.Methods == nil {
						continue
					}
					fromDecl := w.lookupDecl(ts.Name.Pos())
					if fromDecl == nil {
						continue
					}
					for _, f := range it.Methods.List {
						if len(f.Names) != 0 {
							continue
						}
						if target := exprNamedType(u.info, f.Type); target != nil && target.Obj() != nil {
							if _, isIface := target.Underlying().(*types.Interface); isIface {
								if toDecl := w.lookupDecl(target.Obj().Pos()); toDecl != nil && toDecl.ID != fromDecl.ID {
									addHeritage(HeritageEdge{
										From:   fromDecl.ID,
										To:     toDecl.ID,
										Kind:   "IMPLEMENTS",
										Reason: "embedded-interface",
									})
								}
							}
						}
					}
				}
			}
		}
	}

	methodImplSeen := map[string]bool{}
	for _, sr := range w.structDecls {
		if sr.named.TypeParams() != nil && sr.named.TypeParams().Len() > 0 {
			// Uninstantiated generic type: check instantiated or skip unless no free type params conflict
		}
		valType := types.Type(sr.named)
		ptrType := types.NewPointer(sr.named)
		valMset := types.NewMethodSet(valType)
		ptrMset := types.NewMethodSet(ptrType)

		for _, ir := range w.ifaceDecls {
			if ir.ifaceType.NumMethods() == 0 {
				// Empty interfaces (interface{} / any) are satisfied by every Go type;
				// exclude from structural IMPLEMENTS graph comparison.
				continue
			}
			// Skip parameterized interfaces where uninstantiated type params prevent direct Implements()
			if !ir.ifaceType.IsMethodSet() {
				continue
			}
			implVal := types.Implements(valType, ir.ifaceType)
			implPtr := types.Implements(ptrType, ir.ifaceType)
			if !implVal && !implPtr {
				continue
			}

			mset := ptrMset
			if implVal {
				mset = valMset
			}
			// Guard against go/types collapsing unresolved offline external imports to
			// singleton types.Invalid, which can falsely equate distinct packages
			// (alpha-vendor/client vs beta-vendor/client) or undecided dot imports.
			if !w.methodsCompatibleWithInvalidGuard(ir.ifaceType, mset) {
				continue
			}

			reason := "go-structural-implements-pointer"
			if implVal {
				reason = "go-structural-implements"
			}
			addHeritage(HeritageEdge{
				From:              sr.decl.ID,
				To:                ir.decl.ID,
				Kind:              "IMPLEMENTS",
				Reason:            reason,
				ImplementsValue:   implVal,
				ImplementsPointer: implPtr,
			})
			for i := 0; i < ir.ifaceType.NumMethods(); i++ {
				im := ir.ifaceType.Method(i)
				imDecl := w.lookupDecl(im.Origin().Pos())
				if imDecl == nil {
					continue
				}
				sel := mset.Lookup(im.Pkg(), im.Name())
				if sel == nil {
					continue
				}
				cmFunc, ok := sel.Obj().(*types.Func)
				if !ok {
					continue
				}
				cmDecl := w.lookupDecl(cmFunc.Origin().Pos())
				if cmDecl == nil {
					continue
				}
				k := cmDecl.ID + "->" + imDecl.ID
				if !methodImplSeen[k] {
					methodImplSeen[k] = true
					methodImpls = append(methodImpls, MethodImplEdge{
						From:      cmDecl.ID,
						To:        imDecl.ID,
						StructID:  sr.decl.ID,
						Interface: ir.decl.ID,
					})
				}
			}
		}
	}

	// File imports + AST expressions (calls, composite literals, field accesses)
	for _, u := range w.allUnits {
		for _, af := range u.astFiles {
			tf := w.fset.File(af.Pos())
			if tf == nil {
				continue
			}
			fileRel := w.fileRel[tf.Name()]
			isTestFile := strings.HasSuffix(fileRel, "_test.go")
			if u.isTest && !isTestFile {
				continue
			}

			// File-level IMPORTS
			for _, imp := range af.Imports {
				if imp.Path == nil {
					continue
				}
				impPath := unquoteToken(imp.Path.Value)
				cands := w.byImport[impPath]
				for _, cand := range cands {
					if cand.isTest || cand.isXTest {
						continue
					}
					if !w.canImportUnit(u.moduleDir, u.dirRel, cand) {
						continue
					}
					for _, targetAbs := range cand.files {
						if tr, ok := w.fileRel[targetAbs]; ok {
							isBlank := imp.Name != nil && imp.Name.Name == "_"
							addImport(fileRel, tr, isBlank)
						}
					}
				}
			}

			// Walk declarations to track current caller scope stack
			var funcStack []string
			var writtenStack []map[*ast.SelectorExpr]bool
			isWritten := func(sel *ast.SelectorExpr) bool {
				for i := len(writtenStack) - 1; i >= 0; i-- {
					if writtenStack[i][sel] {
						return true
					}
				}
				return false
			}

			var walk func(node ast.Node)
			walk = func(node ast.Node) {
				if node == nil {
					return
				}
				switch n := node.(type) {
				case *ast.FuncDecl:
					prev := funcStack
					if n.Name != nil {
						if d := w.lookupDecl(n.Name.Pos()); d != nil {
							funcStack = append(funcStack, d.ID)
						}
					}
					if n.Body != nil {
						walk(n.Body)
					}
					funcStack = prev
					return

				case *ast.AssignStmt:
					wm := collectLHSWrittenSelectors(n)
					writtenStack = append(writtenStack, wm)
					for _, e := range n.Lhs {
						walk(e)
					}
					for _, e := range n.Rhs {
						walk(e)
					}
					writtenStack = writtenStack[:len(writtenStack)-1]
					return

				case *ast.IncDecStmt:
					wm := collectLHSWrittenSelectors(n)
					writtenStack = append(writtenStack, wm)
					walk(n.X)
					writtenStack = writtenStack[:len(writtenStack)-1]
					return

				case *ast.CallExpr:
					caller := ""
					if len(funcStack) > 0 {
						caller = funcStack[len(funcStack)-1]
					}
					if targetObj := resolveCallTarget(u.info, n); targetObj != nil {
						if targetDecl := w.lookupDecl(targetObj.Origin().Pos()); targetDecl != nil {
							sf, sl, sc := w.utf16Loc(n.Pos())
							_, el, ec := w.utf16Loc(n.End())
							sites = append(sites, Site{
								File:        sf,
								Start:       fmt.Sprintf("%d:%d", sl, sc),
								End:         fmt.Sprintf("%d:%d", el, ec),
								Status:      "resolved",
								Target:      targetDecl.ID,
								Description: targetDecl.Name,
								Kind:        "call",
								Caller:      caller,
							})
							if caller != "" {
								addEdge(caller, targetDecl.ID, "call")
							}
						}
					}
					walk(n.Fun)
					for _, arg := range n.Args {
						walk(arg)
					}
					return

				case *ast.CompositeLit:
					if n.Type != nil {
						caller := ""
						if len(funcStack) > 0 {
							caller = funcStack[len(funcStack)-1]
						}
						if named := exprNamedType(u.info, n.Type); named != nil && named.Obj() != nil {
							if _, isStruct := named.Underlying().(*types.Struct); isStruct {
								if targetDecl := w.lookupDecl(named.Obj().Pos()); targetDecl != nil {
									sf, sl, sc := w.utf16Loc(n.Pos())
									_, el, ec := w.utf16Loc(n.End())
									sites = append(sites, Site{
										File:        sf,
										Start:       fmt.Sprintf("%d:%d", sl, sc),
										End:         fmt.Sprintf("%d:%d", el, ec),
										Status:      "resolved",
										Target:      targetDecl.ID,
										Description: targetDecl.Name,
										Kind:        "constructor",
										Caller:      caller,
									})
									if caller != "" {
										addEdge(caller, targetDecl.ID, "constructor")
									}
								}
							}
						}
					}
					if n.Type != nil {
						walk(n.Type)
					}
					for _, el := range n.Elts {
						walk(el)
					}
					return

				case *ast.SelectorExpr:
					if sel, ok := u.info.Selections[n]; ok && sel.Kind() == types.FieldVal {
						if obj := sel.Obj(); obj != nil {
							if targetDecl := w.lookupDecl(obj.Pos()); targetDecl != nil {
								caller := ""
								if len(funcStack) > 0 {
									caller = funcStack[len(funcStack)-1]
								}
								sf, sl, sc := w.utf16Loc(n.Pos())
								_, el, ec := w.utf16Loc(n.End())
								ak := "read"
								if isWritten(n) {
									ak = "write"
								}
								if caller != "" {
									addAccess(AccessEdge{
										From:       caller,
										To:         targetDecl.ID,
										OwnerID:    targetDecl.OwnerID,
										FieldName:  targetDecl.Name,
										AccessKind: ak,
										File:       sf,
										Start:      fmt.Sprintf("%d:%d", sl, sc),
										End:        fmt.Sprintf("%d:%d", el, ec),
									})
								}
							}
						}
					}
					walk(n.X)
					return
				}

				ast.Inspect(node, func(child ast.Node) bool {
					if child == node {
						return true
					}
					if child == nil {
						return false
					}
					switch child.(type) {
					case *ast.FuncDecl, *ast.AssignStmt, *ast.IncDecStmt, *ast.CallExpr, *ast.CompositeLit, *ast.SelectorExpr:
						walk(child)
						return false
					}
					return true
				})
			}

			for _, decl := range af.Decls {
				walk(decl)
			}
		}
	}

	sort.Slice(w.diagnostics, func(i, j int) bool {
		a, b := w.diagnostics[i], w.diagnostics[j]
		if a.File != b.File {
			return a.File < b.File
		}
		if a.Line != b.Line {
			return a.Line < b.Line
		}
		if a.Column != b.Column {
			return a.Column < b.Column
		}
		return a.Message < b.Message
	})
	sort.Slice(w.declarations, func(i, j int) bool {
		return w.declarations[i].ID < w.declarations[j].ID
	})
	sort.Slice(sites, func(i, j int) bool {
		if sites[i].File != sites[j].File {
			return sites[i].File < sites[j].File
		}
		if sites[i].Start != sites[j].Start {
			return sites[i].Start < sites[j].Start
		}
		if sites[i].End != sites[j].End {
			return sites[i].End < sites[j].End
		}
		return sites[i].Target < sites[j].Target
	})
	sort.Slice(edges, func(i, j int) bool {
		if edges[i].From != edges[j].From {
			return edges[i].From < edges[j].From
		}
		return edges[i].To < edges[j].To
	})
	sort.Slice(heritage, func(i, j int) bool {
		if heritage[i].From != heritage[j].From {
			return heritage[i].From < heritage[j].From
		}
		if heritage[i].To != heritage[j].To {
			return heritage[i].To < heritage[j].To
		}
		return heritage[i].Kind < heritage[j].Kind
	})
	sort.Slice(methodImpls, func(i, j int) bool {
		if methodImpls[i].From != methodImpls[j].From {
			return methodImpls[i].From < methodImpls[j].From
		}
		return methodImpls[i].To < methodImpls[j].To
	})
	sort.Slice(imports, func(i, j int) bool {
		if imports[i].From != imports[j].From {
			return imports[i].From < imports[j].From
		}
		return imports[i].To < imports[j].To
	})
	sort.Slice(accesses, func(i, j int) bool {
		if accesses[i].From != accesses[j].From {
			return accesses[i].From < accesses[j].From
		}
		if accesses[i].To != accesses[j].To {
			return accesses[i].To < accesses[j].To
		}
		return accesses[i].AccessKind < accesses[j].AccessKind
	})

	return Report{
		Producer:     fmt.Sprintf("Go compiler (%s / go/types)", runtime.Version()),
		Root:         w.root,
		Modules:      nonNil(w.modules),
		Diagnostics:  nonNil(w.diagnostics),
		Declarations: nonNil(w.declarations),
		Sites:        nonNil(sites),
		Edges:        nonNil(edges),
		Heritage:     nonNil(heritage),
		MethodImpls:  nonNil(methodImpls),
		Imports:      nonNil(imports),
		Accesses:     nonNil(accesses),
	}
}

func resolveCallTarget(info *types.Info, call *ast.CallExpr) *types.Func {
	if info == nil || call == nil || call.Fun == nil {
		return nil
	}
	fun := ast.Unparen(call.Fun)
	// Strip generic instantiation fn[T](...)
	switch f := fun.(type) {
	case *ast.IndexExpr:
		fun = ast.Unparen(f.X)
	case *ast.IndexListExpr:
		fun = ast.Unparen(f.X)
	}
	// Conversions like User(x) or string(b) have tv.IsType() == true
	if tv, ok := info.Types[fun]; ok && tv.IsType() {
		return nil
	}
	switch f := fun.(type) {
	case *ast.Ident:
		if obj := info.Uses[f]; obj != nil {
			if fn, ok := obj.(*types.Func); ok {
				return fn
			}
		}
	case *ast.SelectorExpr:
		if sel, ok := info.Selections[f]; ok {
			if fn, ok := sel.Obj().(*types.Func); ok {
				return fn
			}
		}
		if obj := info.Uses[f.Sel]; obj != nil {
			if fn, ok := obj.(*types.Func); ok {
				return fn
			}
		}
	}
	return nil
}

func typeContainsInvalid(t types.Type) bool {
	if t == nil {
		return true
	}
	switch v := t.(type) {
	case *types.Basic:
		return v.Kind() == types.Invalid
	case *types.Pointer:
		return typeContainsInvalid(v.Elem())
	case *types.Slice:
		return typeContainsInvalid(v.Elem())
	case *types.Array:
		return typeContainsInvalid(v.Elem())
	case *types.Map:
		return typeContainsInvalid(v.Key()) || typeContainsInvalid(v.Elem())
	case *types.Chan:
		return typeContainsInvalid(v.Elem())
	case *types.Signature:
		for i := 0; i < v.Params().Len(); i++ {
			if typeContainsInvalid(v.Params().At(i).Type()) {
				return true
			}
		}
		for i := 0; i < v.Results().Len(); i++ {
			if typeContainsInvalid(v.Results().At(i).Type()) {
				return true
			}
		}
	case *types.Tuple:
		for i := 0; i < v.Len(); i++ {
			if typeContainsInvalid(v.At(i).Type()) {
				return true
			}
		}
	case *types.Named:
		if v.TypeArgs() != nil {
			for i := 0; i < v.TypeArgs().Len(); i++ {
				if typeContainsInvalid(v.TypeArgs().At(i)) {
					return true
				}
			}
		}
	}
	return false
}

func goImportLocalQualifier(rawPath string) string {
	trimmed := strings.Trim(rawPath, "/")
	parts := strings.Split(trimmed, "/")
	last := parts[len(parts)-1]
	if len(parts) >= 2 && len(last) >= 2 && last[0] == 'v' {
		allDigits := true
		for i := 1; i < len(last); i++ {
			if last[i] < '0' || last[i] > '9' {
				allDigits = false
				break
			}
		}
		if allDigits {
			last = parts[len(parts)-2]
		}
	}
	if dot := strings.LastIndexByte(last, '.'); dot > 0 && len(last) > dot+2 && last[dot+1] == 'v' {
		// e.g. gopkg.in/yaml.v3 -> yaml
		last = last[:dot]
	}
	return last
}

func (w *workspace) canonicalTypeExpr(info *types.Info, imports map[string]string, hasUnresolvedDot bool, expr ast.Expr) (string, bool) {
	if expr == nil {
		return "", false
	}
	if tv, ok := info.Types[expr]; ok && tv.Type != nil && !typeContainsInvalid(tv.Type) {
		return types.TypeString(tv.Type, nil), true
	}
	switch e := expr.(type) {
	case *ast.StarExpr:
		inner, ok := w.canonicalTypeExpr(info, imports, hasUnresolvedDot, e.X)
		return "*" + inner, ok
	case *ast.ArrayType:
		inner, ok := w.canonicalTypeExpr(info, imports, hasUnresolvedDot, e.Elt)
		if e.Len == nil {
			return "[]" + inner, ok
		}
		return "[...]" + inner, ok
	case *ast.Ellipsis:
		inner, ok := w.canonicalTypeExpr(info, imports, hasUnresolvedDot, e.Elt)
		return "..." + inner, ok
	case *ast.MapType:
		k, ok1 := w.canonicalTypeExpr(info, imports, hasUnresolvedDot, e.Key)
		v, ok2 := w.canonicalTypeExpr(info, imports, hasUnresolvedDot, e.Value)
		return "map[" + k + "]" + v, ok1 && ok2
	case *ast.ChanType:
		inner, ok := w.canonicalTypeExpr(info, imports, hasUnresolvedDot, e.Value)
		return fmt.Sprintf("chan(%d)%s", e.Dir, inner), ok
	case *ast.ParenExpr:
		return w.canonicalTypeExpr(info, imports, hasUnresolvedDot, e.X)
	case *ast.SelectorExpr:
		if hasUnresolvedDot {
			return "", false
		}
		pkgIdent, ok := ast.Unparen(e.X).(*ast.Ident)
		if !ok {
			return "", false
		}
		impPath, found := imports[pkgIdent.Name]
		if !found {
			return "", false
		}
		return impPath + "." + e.Sel.Name, true
	case *ast.Ident:
		// An unresolved bare identifier cannot be safely equated across packages/files
		return "", false
	}
	return "", false
}

func (w *workspace) canonicalInvalidSignature(pos token.Pos) ([]string, bool) {
	fi, ok := w.funcAstByPos[pos]
	if !ok || fi.ftype == nil || fi.file == nil || fi.unit == nil {
		return nil, false
	}
	imports := map[string]string{}
	hasUnresolvedDot := false
	for _, imp := range fi.file.Imports {
		if imp.Path == nil {
			continue
		}
		p := unquoteToken(imp.Path.Value)
		if imp.Name != nil && imp.Name.Name == "." {
			if _, local := w.byImport[p]; !local && !isStdlibPath(p) {
				hasUnresolvedDot = true
			}
			continue
		}
		if imp.Name != nil && imp.Name.Name == "_" {
			continue
		}
		localName := ""
		if imp.Name != nil {
			localName = imp.Name.Name
		} else {
			localName = goImportLocalQualifier(p)
		}
		imports[localName] = p
	}

	var sig []string
	collectList := func(prefix string, fl *ast.FieldList) bool {
		if fl == nil {
			return true
		}
		for _, f := range fl.List {
			ts, ok := w.canonicalTypeExpr(fi.unit.info, imports, hasUnresolvedDot, f.Type)
			if !ok {
				return false
			}
			count := len(f.Names)
			if count == 0 {
				count = 1
			}
			for i := 0; i < count; i++ {
				sig = append(sig, prefix+ts)
			}
		}
		return true
	}
	if !collectList("P:", fi.ftype.Params) || !collectList("R:", fi.ftype.Results) {
		return nil, false
	}
	return sig, true
}

func (w *workspace) methodsCompatibleWithInvalidGuard(iface *types.Interface, mset *types.MethodSet) bool {
	for i := 0; i < iface.NumMethods(); i++ {
		im := iface.Method(i)
		sel := mset.Lookup(im.Pkg(), im.Name())
		if sel == nil {
			return false
		}
		cmFunc, ok := sel.Obj().(*types.Func)
		if !ok {
			return false
		}
		if !typeContainsInvalid(im.Type()) && !typeContainsInvalid(cmFunc.Type()) {
			continue
		}
		iSig, ok1 := w.canonicalInvalidSignature(im.Origin().Pos())
		cSig, ok2 := w.canonicalInvalidSignature(cmFunc.Origin().Pos())
		if !ok1 || !ok2 || len(iSig) != len(cSig) {
			return false
		}
		for j := range iSig {
			if iSig[j] != cSig[j] {
				return false
			}
		}
	}
	return true
}

func nonNil[T any](s []T) []T {
	if s == nil {
		return []T{}
	}
	return s
}

func main() {
	includeTests := flag.Bool("tests", false, "include *_test.go files when checking packages")
	flag.Parse()
	if flag.NArg() < 1 {
		fmt.Fprintln(os.Stderr, "usage: oracle [--tests] <fixture-dir>")
		os.Exit(2)
	}
	dir := flag.Arg(0)

	w, err := collectWorkspace(dir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "collect workspace %s: %v\n", dir, err)
		os.Exit(1)
	}

	var activeUnits []*pkgUnit
	for _, u := range w.allUnits {
		if !*includeTests && (u.isTest || u.isXTest) {
			continue
		}
		activeUnits = append(activeUnits, u)
		_, _ = w.checkUnit(u)
	}
	w.allUnits = activeUnits

	report := w.buildReport()
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(report); err != nil {
		fmt.Fprintf(os.Stderr, "encode json: %v\n", err)
		os.Exit(1)
	}
}
