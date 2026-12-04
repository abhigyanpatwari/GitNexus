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

const (
	testFileSuffix = "_test.go"
	edgeExtends    = "EXTENDS"
	edgeImplements = "IMPLEMENTS"
)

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

func addGoWorkUseToken(use map[string]bool, workDir, tok string) {
	cleaned := normSlash(filepath.Join(workDir, unquoteToken(tok)))
	if cleaned == "." {
		cleaned = ""
	}
	use[cleaned] = true
}

func stripGoComment(raw string) string {
	if idx := strings.Index(raw, "//"); idx >= 0 {
		raw = raw[:idx]
	}
	return strings.TrimSpace(raw)
}

func parseGoWorkUseStart(use map[string]bool, workDir, rest string) bool {
	if strings.HasPrefix(rest, "(") {
		after := strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(rest, "("), ")"))
		if after != "" {
			addGoWorkUseToken(use, workDir, after)
		}
		return !strings.Contains(rest, ")")
	}
	if fields := strings.Fields(rest); len(fields) > 0 {
		addGoWorkUseToken(use, workDir, fields[0])
	}
	return false
}

func parseGoWork(workDir, content string) map[string]bool {
	use := map[string]bool{}
	inBlock := false
	for _, raw := range strings.Split(content, "\n") {
		line := stripGoComment(raw)
		if line == "" {
			continue
		}
		if inBlock {
			if strings.HasPrefix(line, ")") {
				inBlock = false
				continue
			}
			for _, tok := range strings.Fields(line) {
				addGoWorkUseToken(use, workDir, tok)
			}
			continue
		}
		if strings.HasPrefix(line, "use") {
			inBlock = parseGoWorkUseStart(use, workDir, strings.TrimSpace(strings.TrimPrefix(line, "use")))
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

func (w *workspace) recordParseError(abs string, src []byte, err error) {
	rel := w.fileRel[normSlash(abs)]
	if errList, ok := err.(scanner.ErrorList); ok {
		for _, e := range errList {
			col := utf8ColToUTF16(src, e.Pos.Line, e.Pos.Column-1)
			w.addDiagnostic(rel, e.Pos.Line, col, "parse", e.Msg, "error")
		}
		return
	}
	w.addDiagnostic(rel, 1, 0, "parse", err.Error(), "error")
}

func (w *workspace) parseUnitFiles(u *pkgUnit) ([]*ast.File, error) {
	var parsed []*ast.File
	for _, abs := range u.files {
		src, err := os.ReadFile(abs)
		if err != nil {
			return nil, err
		}
		normAbs := normSlash(abs)
		w.fileBytes[normAbs] = src
		af, err := parser.ParseFile(w.fset, normAbs, src, parser.ParseComments)
		if err != nil {
			w.recordParseError(abs, src, err)
		}
		if af != nil {
			parsed = append(parsed, af)
		}
	}
	return parsed, nil
}

func (w *workspace) importXTestBase(u *pkgUnit, importPath string) (*types.Package, bool, error) {
	if !u.isXTest || importPath != u.importPath {
		return nil, false, nil
	}
	for _, cand := range w.byImport[importPath] {
		if !cand.isXTest && !cand.isTest {
			pkg, err := w.checkUnit(cand)
			return pkg, true, err
		}
	}
	return nil, false, nil
}

func (w *workspace) importLocalUnit(u *pkgUnit, importPath string) (*types.Package, bool, error) {
	cands, ok := w.byImport[importPath]
	if !ok {
		return nil, false, nil
	}
	var matches []*types.Package
	for _, cand := range cands {
		if cand.isTest || cand.isXTest || !w.canImportUnit(u.moduleDir, u.dirRel, cand) {
			continue
		}
		pkg, err := w.checkUnit(cand)
		if pkg != nil {
			matches = append(matches, pkg)
		} else if err != nil {
			return nil, true, err
		}
	}
	if len(matches) == 1 {
		return matches[0], true, nil
	}
	if len(matches) > 1 {
		return nil, true, fmt.Errorf("ambiguous local package import %q", importPath)
	}
	return nil, false, nil
}

func (w *workspace) importStdlibPackage(importPath string) (*types.Package, error) {
	if cached, ok := w.stdlibCache[importPath]; ok {
		return cached, nil
	}
	if !isStdlibPath(importPath) {
		return nil, fmt.Errorf("could not import %s (external package not available offline)", importPath)
	}
	pkg, err := w.stdlibImp.Import(importPath)
	if err == nil {
		w.stdlibCache[importPath] = pkg
		return pkg, nil
	}
	// Fallback to source importer if default importer failed
	srcImp := importer.ForCompiler(w.fset, "source", nil)
	if pkg2, err2 := srcImp.Import(importPath); err2 == nil {
		w.stdlibCache[importPath] = pkg2
		return pkg2, nil
	}
	return nil, err
}

func (w *workspace) newUnitImporter(u *pkgUnit) types.Importer {
	return importerFunc(func(importPath string) (*types.Package, error) {
		if importPath == "unsafe" {
			return types.Unsafe, nil
		}
		if pkg, handled, err := w.importXTestBase(u, importPath); handled {
			return pkg, err
		}
		if pkg, handled, err := w.importLocalUnit(u, importPath); handled {
			return pkg, err
		}
		return w.importStdlibPackage(importPath)
	})
}

func (w *workspace) recordTypeError(u *pkgUnit, err error) {
	te, ok := err.(types.Error)
	if !ok {
		w.addDiagnostic(u.dirRel, 1, 0, "typecheck", err.Error(), "error")
		return
	}
	f, l, c := w.utf16Loc(te.Pos)
	code := "typecheck"
	if te.Soft {
		code = "typecheck-soft"
	}
	w.addDiagnostic(f, l, c, code, te.Msg, "error")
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

	parsed, err := w.parseUnitFiles(u)
	if err != nil {
		return nil, err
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

	pkgPath := u.importPath
	if u.isXTest {
		pkgPath = u.importPath + "_test"
	}
	conf := types.Config{
		Importer: w.newUnitImporter(u),
		Error:    func(err error) { w.recordTypeError(u, err) },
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

func utf8ColToUTF16(content []byte, line1Based, col0BasedBytes int) int {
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

func newWorkspace(absRoot string) *workspace {
	return &workspace{
		root:         normSlash(absRoot),
		fset:         token.NewFileSet(),
		fileBytes:    map[string][]byte{},
		fileRel:      map[string]string{},
		byImport:     map[string][]*pkgUnit{},
		byDir:        map[string]*pkgFiles{},
		stdlibImp:    importer.Default(),
		stdlibCache:  map[string]*types.Package{},
		diagSeen:     map[string]bool{},
		declByPos:    map[token.Pos]*Declaration{},
		declByObjLoc: map[string]*Declaration{},
		funcAstByPos: map[token.Pos]funcAstInfo{},
	}
}

func shouldSkipWorkspaceDir(name string) bool {
	return name == ".git" || name == "node_modules" || name == "vendor" || (name != "." && strings.HasPrefix(name, "."))
}

func computeDirRel(absRoot, p string) (string, string) {
	relRaw, _ := filepath.Rel(absRoot, p)
	rel := normSlash(relRaw)
	dirRel := normSlash(filepath.Dir(relRaw))
	if dirRel == "." {
		dirRel = ""
	}
	return rel, dirRel
}

func (w *workspace) recordWorkspaceFile(
	absRoot, p string,
	d fs.DirEntry,
	dirFiles map[string][]string,
	goMods *[]ModuleInfo,
	goWorks *[]WorkFile,
) error {
	name := d.Name()
	if d.IsDir() {
		if shouldSkipWorkspaceDir(name) {
			return filepath.SkipDir
		}
		return nil
	}
	rel, dirRel := computeDirRel(absRoot, p)
	switch {
	case name == "go.mod":
		if data, err := os.ReadFile(p); err == nil {
			if modPath := parseGoMod(string(data)); modPath != "" {
				*goMods = append(*goMods, ModuleInfo{Dir: dirRel, ModulePath: modPath})
			}
		}
	case name == "go.work":
		if data, err := os.ReadFile(p); err == nil {
			*goWorks = append(*goWorks, WorkFile{Dir: dirRel, Use: parseGoWork(dirRel, string(data))})
		}
	case strings.HasSuffix(name, ".go"):
		normPath := normSlash(p)
		w.fileRel[normPath] = rel
		dirFiles[dirRel] = append(dirFiles[dirRel], normPath)
	}
	return nil
}

func lessDirOrder(dirA, dirB string) bool {
	if len(dirA) != len(dirB) {
		return len(dirA) > len(dirB)
	}
	return dirA < dirB
}

func (w *workspace) scanWorkspaceTree(absRoot string) (map[string][]string, error) {
	var goMods []ModuleInfo
	var goWorks []WorkFile
	dirFiles := map[string][]string{}

	err := filepath.WalkDir(absRoot, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		return w.recordWorkspaceFile(absRoot, p, d, dirFiles, &goMods, &goWorks)
	})
	if err != nil {
		return nil, err
	}

	sort.Slice(goMods, func(i, j int) bool { return lessDirOrder(goMods[i].Dir, goMods[j].Dir) })
	sort.Slice(goWorks, func(i, j int) bool { return lessDirOrder(goWorks[i].Dir, goWorks[j].Dir) })
	w.modules = goMods
	w.workFiles = goWorks
	return dirFiles, nil
}

func buildDirImportPath(dirRel, modDir, modPath string) string {
	if modPath == "" {
		if dirRel == "" {
			return "."
		}
		return dirRel
	}
	if dirRel == modDir {
		return modPath
	}
	if modDir == "" {
		return modPath + "/" + dirRel
	}
	return modPath + "/" + strings.TrimPrefix(dirRel, modDir+"/")
}

func classifyDirFile(buildCtx build.Context, pf *pkgFiles, abs string) {
	absDir := filepath.Dir(filepath.FromSlash(abs))
	base := filepath.Base(abs)
	if match, merr := buildCtx.MatchFile(absDir, base); merr == nil && !match {
		return
	}
	f, _ := parser.ParseFile(token.NewFileSet(), abs, nil, parser.PackageClauseOnly)
	if f == nil || f.Name == nil {
		return
	}
	pkgName := f.Name.Name
	if !strings.HasSuffix(base, testFileSuffix) {
		if pf.PkgName == "" {
			pf.PkgName = pkgName
		}
		pf.GoFiles = append(pf.GoFiles, abs)
		return
	}
	if strings.HasSuffix(pkgName, "_test") {
		pf.XTestFiles = append(pf.XTestFiles, abs)
		return
	}
	if pf.PkgName == "" {
		pf.PkgName = pkgName
	}
	pf.TestFiles = append(pf.TestFiles, abs)
}

func (w *workspace) registerDirPackageUnits(pf *pkgFiles) {
	if len(pf.GoFiles) == 0 && len(pf.TestFiles) == 0 && len(pf.XTestFiles) == 0 {
		return
	}
	w.byDir[pf.DirRel] = pf

	if len(pf.GoFiles) > 0 {
		u := &pkgUnit{
			id:         pf.DirRel + ":" + pf.ImportPath,
			importPath: pf.ImportPath,
			dirRel:     pf.DirRel,
			moduleDir:  pf.ModuleDir,
			files:      pf.GoFiles,
		}
		w.byImport[pf.ImportPath] = append(w.byImport[pf.ImportPath], u)
		w.allUnits = append(w.allUnits, u)
	}
	if len(pf.TestFiles) > 0 {
		combined := append(append([]string{}, pf.GoFiles...), pf.TestFiles...)
		w.allUnits = append(w.allUnits, &pkgUnit{
			id:         pf.DirRel + ":" + pf.ImportPath + "[test]",
			importPath: pf.ImportPath,
			dirRel:     pf.DirRel,
			moduleDir:  pf.ModuleDir,
			isTest:     true,
			files:      combined,
		})
	}
	if len(pf.XTestFiles) > 0 {
		w.allUnits = append(w.allUnits, &pkgUnit{
			id:         pf.DirRel + ":" + pf.ImportPath + "[xtest]",
			importPath: pf.ImportPath,
			dirRel:     pf.DirRel,
			moduleDir:  pf.ModuleDir,
			isXTest:    true,
			files:      pf.XTestFiles,
		})
	}
}

func collectWorkspace(root string) (*workspace, error) {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	w := newWorkspace(absRoot)
	dirFiles, err := w.scanWorkspaceTree(absRoot)
	if err != nil {
		return nil, err
	}

	dirs := make([]string, 0, len(dirFiles))
	for d := range dirFiles {
		dirs = append(dirs, d)
	}
	sort.Strings(dirs)

	buildCtx := build.Default
	for _, dirRel := range dirs {
		files := dirFiles[dirRel]
		sort.Strings(files)
		modDir, modPath := w.nearestModuleDir(dirRel)
		pf := &pkgFiles{
			DirRel:     dirRel,
			ImportPath: buildDirImportPath(dirRel, modDir, modPath),
			ModuleDir:  modDir,
		}
		for _, abs := range files {
			classifyDirFile(buildCtx, pf, abs)
		}
		w.registerDirPackageUnits(pf)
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

func declaredNamedType(u *pkgUnit, ident *ast.Ident) *types.Named {
	if obj := u.info.Defs[ident]; obj != nil {
		if n, ok := obj.Type().(*types.Named); ok {
			return n.Origin()
		}
	}
	return nil
}

func (w *workspace) extractEmbeddedEdgeKind(info *types.Info, expr ast.Expr) (*Declaration, string, bool) {
	target := exprNamedType(info, expr)
	if target == nil || target.Obj() == nil {
		return nil, "", false
	}
	tgtDecl := w.lookupDecl(target.Obj().Pos())
	if tgtDecl == nil {
		return nil, "", false
	}
	if _, isIface := target.Underlying().(*types.Interface); isIface {
		return tgtDecl, edgeImplements, true
	}
	return tgtDecl, edgeExtends, true
}

func (w *workspace) indexStructFieldNames(
	u *pkgUnit,
	td *Declaration,
	f *ast.Field,
	isTestFile bool,
	seenID map[string]bool,
) {
	_, pel, pec := w.utf16Loc(f.End())
	for _, fn := range f.Names {
		pf, pl, pc := w.utf16Loc(fn.Pos())
		pid := declKey(pf, pl, pc)
		if seenID[pid] {
			continue
		}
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

func (w *workspace) indexStructDetails(
	u *pkgUnit,
	td *Declaration,
	st *ast.StructType,
	named *types.Named,
	isTestFile bool,
	seenID map[string]bool,
) {
	emb := map[string]string{}
	if st.Fields != nil {
		for _, f := range st.Fields.List {
			if len(f.Names) == 0 {
				if tgtDecl, ek, ok := w.extractEmbeddedEdgeKind(u.info, f.Type); ok {
					emb[tgtDecl.ID] = ek
				}
				continue
			}
			w.indexStructFieldNames(u, td, f, isTestFile, seenID)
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
}

func (w *workspace) indexInterfaceMethodField(
	u *pkgUnit,
	af *ast.File,
	td *Declaration,
	f *ast.Field,
	isTestFile bool,
	seenID map[string]bool,
	ifaceMethods map[token.Pos]*Declaration,
) {
	if len(f.Names) == 0 {
		return
	}
	mn := f.Names[0]
	mf, ml, mc := w.utf16Loc(mn.Pos())
	_, mel, mec := w.utf16Loc(f.End())
	mid := declKey(mf, ml, mc)
	if seenID[mid] {
		return
	}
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

func (w *workspace) indexInterfaceMethods(
	u *pkgUnit,
	af *ast.File,
	td *Declaration,
	it *ast.InterfaceType,
	named *types.Named,
	isTestFile bool,
	seenID map[string]bool,
) {
	ifaceMethods := map[token.Pos]*Declaration{}
	var ifaceT *types.Interface
	if named != nil {
		if under, ok := named.Underlying().(*types.Interface); ok {
			ifaceT = under
		}
	}
	if it.Methods != nil {
		for _, f := range it.Methods.List {
			w.indexInterfaceMethodField(u, af, td, f, isTestFile, seenID, ifaceMethods)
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

func (w *workspace) indexTypeSpec(
	u *pkgUnit,
	af *ast.File,
	ts *ast.TypeSpec,
	isTestFile bool,
	seenID map[string]bool,
) {
	if ts.Name == nil || ts.Assign.IsValid() {
		// Type alias `type X = Y` is not emitted as Struct/Interface in GitNexus Go
		return
	}
	var kind string
	switch ts.Type.(type) {
	case *ast.StructType:
		kind = "Struct"
	case *ast.InterfaceType:
		kind = "Interface"
	default:
		return
	}
	sf, sl, sc := w.utf16Loc(ts.Name.Pos())
	_, el, ec := w.utf16Loc(ts.End())
	id := declKey(sf, sl, sc)
	if seenID[id] {
		return
	}
	seenID[id] = true

	named := declaredNamedType(u, ts.Name)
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
		w.indexStructDetails(u, td, st, named, isTestFile, seenID)
	} else if it, ok := ts.Type.(*ast.InterfaceType); ok {
		w.indexInterfaceMethods(u, af, td, it, named, isTestFile, seenID)
	}
}

func (w *workspace) indexFuncDecl(
	u *pkgUnit,
	af *ast.File,
	d *ast.FuncDecl,
	isTestFile bool,
	seenID map[string]bool,
) {
	if d.Name == nil {
		return
	}
	if d.Type != nil {
		w.funcAstByPos[d.Name.Pos()] = funcAstInfo{file: af, unit: u, ftype: d.Type}
	}
	ff, fl, fc := w.utf16Loc(d.Pos())
	_, fel, fec := w.utf16Loc(d.End())
	id := declKey(ff, fl, fc)
	if seenID[id] {
		return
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

func (w *workspace) indexUnitFileDeclarations(
	u *pkgUnit,
	af *ast.File,
	isTestFile bool,
	seenID map[string]bool,
) {
	for _, decl := range af.Decls {
		switch d := decl.(type) {
		case *ast.GenDecl:
			if d.Tok != token.TYPE {
				continue
			}
			for _, spec := range d.Specs {
				if ts, ok := spec.(*ast.TypeSpec); ok {
					w.indexTypeSpec(u, af, ts, isTestFile, seenID)
				}
			}
		case *ast.FuncDecl:
			w.indexFuncDecl(u, af, d, isTestFile, seenID)
		}
	}
}

func (w *workspace) backfillStructEmbedded(
	u *pkgUnit,
	ts *ast.TypeSpec,
	structByID map[string]*structRecord,
) {
	if ts.Name == nil {
		return
	}
	td := w.lookupDecl(ts.Name.Pos())
	st, ok := ts.Type.(*ast.StructType)
	if td == nil || !ok || st.Fields == nil {
		return
	}
	sr := structByID[td.ID]
	if sr == nil {
		return
	}
	for _, f := range st.Fields.List {
		if len(f.Names) != 0 {
			continue
		}
		if tgtDecl, ek, ok := w.extractEmbeddedEdgeKind(u.info, f.Type); ok {
			sr.embedded[tgtDecl.ID] = ek
		}
	}
}

func (w *workspace) backfillMethodOwner(u *pkgUnit, d *ast.FuncDecl) {
	if d.Name == nil || d.Recv == nil || len(d.Recv.List) == 0 {
		return
	}
	fd := w.lookupDecl(d.Name.Pos())
	if fd == nil || fd.OwnerID != "" {
		return
	}
	if target := exprNamedType(u.info, d.Recv.List[0].Type); target != nil && target.Obj() != nil {
		fd.OwnerName = target.Obj().Name()
		if ownerDecl := w.lookupDecl(target.Obj().Pos()); ownerDecl != nil {
			fd.OwnerID = ownerDecl.ID
		}
	}
}

func (w *workspace) backfillUnitFile(
	u *pkgUnit,
	af *ast.File,
	structByID map[string]*structRecord,
) {
	for _, decl := range af.Decls {
		switch d := decl.(type) {
		case *ast.GenDecl:
			if d.Tok != token.TYPE {
				continue
			}
			for _, spec := range d.Specs {
				if ts, ok := spec.(*ast.TypeSpec); ok {
					w.backfillStructEmbedded(u, ts, structByID)
				}
			}
		case *ast.FuncDecl:
			w.backfillMethodOwner(u, d)
		}
	}
}

func (w *workspace) indexPrimaryUnit(u *pkgUnit, seenID map[string]bool) {
	for _, af := range u.astFiles {
		tf := w.fset.File(af.Pos())
		if tf == nil {
			continue
		}
		isTestFile := strings.HasSuffix(w.fileRel[tf.Name()], testFileSuffix)
		if u.isTest && !isTestFile {
			continue
		}
		w.indexUnitFileDeclarations(u, af, isTestFile, seenID)
	}
}

func (w *workspace) backfillUnitDeclarations(u *pkgUnit, structByID map[string]*structRecord) {
	for _, af := range u.astFiles {
		if w.fset.File(af.Pos()) != nil {
			w.backfillUnitFile(u, af, structByID)
		}
	}
}

func (w *workspace) indexDeclarations() {
	seenID := map[string]bool{}
	for _, u := range w.allUnits {
		w.indexPrimaryUnit(u, seenID)
	}

	// Second pass: fill struct embedded targets and Method ownerIDs if a method or struct
	// appeared earlier in file/package iteration order than its target TypeSpec.
	structByID := map[string]*structRecord{}
	for _, sr := range w.structDecls {
		structByID[sr.decl.ID] = sr
	}
	for _, u := range w.allUnits {
		w.backfillUnitDeclarations(u, structByID)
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

type reportBuilder struct {
	w              *workspace
	sites          []Site
	edges          []Edge
	imports        []ImportEdge
	accesses       []AccessEdge
	heritage       []HeritageEdge
	methodImpls    []MethodImplEdge
	edgeSeen       map[string]bool
	importSeen     map[string]bool
	accessSeen     map[string]bool
	heritageIdx    map[string]int
	methodImplSeen map[string]bool
}

func newReportBuilder(w *workspace) *reportBuilder {
	return &reportBuilder{
		w:              w,
		edgeSeen:       map[string]bool{},
		importSeen:     map[string]bool{},
		accessSeen:     map[string]bool{},
		heritageIdx:    map[string]int{},
		methodImplSeen: map[string]bool{},
	}
}

func (rb *reportBuilder) addEdge(from, to, kind string) {
	k := from + "|" + to + "|" + kind
	if rb.edgeSeen[k] {
		return
	}
	rb.edgeSeen[k] = true
	rb.edges = append(rb.edges, Edge{From: from, To: to, Kind: kind})
}

func (rb *reportBuilder) addImport(fromFile, toFile string, blank bool) {
	k := fmt.Sprintf("%s->%s|%v", fromFile, toFile, blank)
	if rb.importSeen[k] {
		return
	}
	rb.importSeen[k] = true
	rb.imports = append(rb.imports, ImportEdge{From: fromFile, To: toFile, Blank: blank})
}

func (rb *reportBuilder) addAccess(a AccessEdge) {
	k := a.File + "#" + a.Start + ".." + a.End + "|" + a.To + "|" + a.AccessKind
	if rb.accessSeen[k] {
		return
	}
	rb.accessSeen[k] = true
	rb.accesses = append(rb.accesses, a)
}

func (rb *reportBuilder) addHeritage(h HeritageEdge) {
	k := h.From + "|" + h.To + "|" + h.Kind
	if idx, exists := rb.heritageIdx[k]; exists {
		rb.heritage[idx].ImplementsValue = rb.heritage[idx].ImplementsValue || h.ImplementsValue
		rb.heritage[idx].ImplementsPointer = rb.heritage[idx].ImplementsPointer || h.ImplementsPointer
		return
	}
	rb.heritageIdx[k] = len(rb.heritage)
	rb.heritage = append(rb.heritage, h)
}

func (rb *reportBuilder) addMethodImpl(m MethodImplEdge) {
	k := m.StructID + "|" + m.Interface + "|" + m.From + "->" + m.To
	if rb.methodImplSeen[k] {
		return
	}
	rb.methodImplSeen[k] = true
	rb.methodImpls = append(rb.methodImpls, m)
}

func (rb *reportBuilder) collectInterfaceSpecEmbeds(u *pkgUnit, spec ast.Spec) {
	ts, ok := spec.(*ast.TypeSpec)
	if !ok || ts.Name == nil {
		return
	}
	it, ok := ts.Type.(*ast.InterfaceType)
	if !ok || it.Methods == nil {
		return
	}
	fromDecl := rb.w.lookupDecl(ts.Name.Pos())
	if fromDecl == nil {
		return
	}
	for _, f := range it.Methods.List {
		if len(f.Names) != 0 {
			continue
		}
		toDecl, ek, ok := rb.w.extractEmbeddedEdgeKind(u.info, f.Type)
		if ok && ek == edgeImplements && toDecl.ID != fromDecl.ID {
			rb.addHeritage(HeritageEdge{
				From:   fromDecl.ID,
				To:     toDecl.ID,
				Kind:   edgeImplements,
				Reason: "embedded-interface",
			})
		}
	}
}

func (rb *reportBuilder) collectUnitInterfaceEmbeds(u *pkgUnit) {
	for _, af := range u.astFiles {
		for _, decl := range af.Decls {
			gd, ok := decl.(*ast.GenDecl)
			if !ok || gd.Tok != token.TYPE {
				continue
			}
			for _, spec := range gd.Specs {
				rb.collectInterfaceSpecEmbeds(u, spec)
			}
		}
	}
}

func (rb *reportBuilder) collectEmbeddedHeritage() {
	for _, sr := range rb.w.structDecls {
		for tgtID, ek := range sr.embedded {
			rb.addHeritage(HeritageEdge{
				From:   sr.decl.ID,
				To:     tgtID,
				Kind:   ek,
				Reason: "embedded",
			})
		}
	}
	for _, u := range rb.w.allUnits {
		rb.collectUnitInterfaceEmbeds(u)
	}
}

func (rb *reportBuilder) recordInterfaceMethodImpls(sr *structRecord, ir *ifaceRecord, mset *types.MethodSet) {
	for i := 0; i < ir.ifaceType.NumMethods(); i++ {
		im := ir.ifaceType.Method(i)
		imDecl := rb.w.lookupDecl(im.Origin().Pos())
		sel := mset.Lookup(im.Pkg(), im.Name())
		if imDecl == nil || sel == nil {
			continue
		}
		cmFunc, ok := sel.Obj().(*types.Func)
		if !ok {
			continue
		}
		cmDecl := rb.w.lookupDecl(cmFunc.Origin().Pos())
		if cmDecl != nil {
			rb.addMethodImpl(MethodImplEdge{
				From:      cmDecl.ID,
				To:        imDecl.ID,
				StructID:  sr.decl.ID,
				Interface: ir.decl.ID,
			})
		}
	}
}

func (rb *reportBuilder) checkStructIfacePair(
	sr *structRecord,
	ir *ifaceRecord,
	valType, ptrType types.Type,
	valMset, ptrMset *types.MethodSet,
) {
	// Exclude empty interfaces (every type implements them) and uninstantiated parameterized interfaces.
	if ir.ifaceType.NumMethods() == 0 || !ir.ifaceType.IsMethodSet() {
		return
	}
	implVal := types.Implements(valType, ir.ifaceType)
	implPtr := types.Implements(ptrType, ir.ifaceType)
	if !implVal && !implPtr {
		return
	}
	mset := ptrMset
	reason := "go-structural-implements-pointer"
	if implVal {
		mset = valMset
		reason = "go-structural-implements"
	}
	// Guard against go/types collapsing unresolved offline external imports to
	// singleton types.Invalid, which can falsely equate distinct packages.
	if !rb.w.methodsCompatibleWithInvalidGuard(ir.ifaceType, mset) {
		return
	}
	rb.addHeritage(HeritageEdge{
		From:              sr.decl.ID,
		To:                ir.decl.ID,
		Kind:              edgeImplements,
		Reason:            reason,
		ImplementsValue:   implVal,
		ImplementsPointer: implPtr,
	})
	rb.recordInterfaceMethodImpls(sr, ir, mset)
}

func (rb *reportBuilder) collectStructuralImplements() {
	for _, sr := range rb.w.structDecls {
		valType := types.Type(sr.named)
		ptrType := types.NewPointer(sr.named)
		valMset := types.NewMethodSet(valType)
		ptrMset := types.NewMethodSet(ptrType)
		for _, ir := range rb.w.ifaceDecls {
			rb.checkStructIfacePair(sr, ir, valType, ptrType, valMset, ptrMset)
		}
	}
}

func (rb *reportBuilder) collectImportCandidateFiles(cand *pkgUnit, fileRel string, isBlank bool) {
	for _, targetAbs := range cand.files {
		if tr, ok := rb.w.fileRel[targetAbs]; ok {
			rb.addImport(fileRel, tr, isBlank)
		}
	}
}

func (rb *reportBuilder) collectFileImportSpec(u *pkgUnit, imp *ast.ImportSpec, fileRel string) {
	if imp.Path == nil {
		return
	}
	impPath := unquoteToken(imp.Path.Value)
	isBlank := imp.Name != nil && imp.Name.Name == "_"
	for _, cand := range rb.w.byImport[impPath] {
		if cand.isTest || cand.isXTest || !rb.w.canImportUnit(u.moduleDir, u.dirRel, cand) {
			continue
		}
		rb.collectImportCandidateFiles(cand, fileRel, isBlank)
	}
}

func (rb *reportBuilder) collectFileImports(u *pkgUnit, af *ast.File, fileRel string) {
	for _, imp := range af.Imports {
		rb.collectFileImportSpec(u, imp, fileRel)
	}
}

type unitASTWalker struct {
	rb           *reportBuilder
	u            *pkgUnit
	funcStack    []string
	writtenStack []map[*ast.SelectorExpr]bool
}

func (aw *unitASTWalker) currentCaller() string {
	if len(aw.funcStack) == 0 {
		return ""
	}
	return aw.funcStack[len(aw.funcStack)-1]
}

func (aw *unitASTWalker) isWritten(sel *ast.SelectorExpr) bool {
	for i := len(aw.writtenStack) - 1; i >= 0; i-- {
		if aw.writtenStack[i][sel] {
			return true
		}
	}
	return false
}

func (aw *unitASTWalker) walkFuncDecl(n *ast.FuncDecl) {
	prev := aw.funcStack
	if n.Name != nil {
		if d := aw.rb.w.lookupDecl(n.Name.Pos()); d != nil {
			aw.funcStack = append(aw.funcStack, d.ID)
		}
	}
	if n.Body != nil {
		aw.walk(n.Body)
	}
	aw.funcStack = prev
}

func (aw *unitASTWalker) walkAssignStmt(n *ast.AssignStmt) {
	aw.writtenStack = append(aw.writtenStack, collectLHSWrittenSelectors(n))
	for _, e := range n.Lhs {
		aw.walk(e)
	}
	for _, e := range n.Rhs {
		aw.walk(e)
	}
	aw.writtenStack = aw.writtenStack[:len(aw.writtenStack)-1]
}

func (aw *unitASTWalker) walkIncDecStmt(n *ast.IncDecStmt) {
	aw.writtenStack = append(aw.writtenStack, collectLHSWrittenSelectors(n))
	aw.walk(n.X)
	aw.writtenStack = aw.writtenStack[:len(aw.writtenStack)-1]
}

func (aw *unitASTWalker) recordSiteAndEdge(n ast.Node, targetDecl *Declaration, kind string) {
	caller := aw.currentCaller()
	sf, sl, sc := aw.rb.w.utf16Loc(n.Pos())
	_, el, ec := aw.rb.w.utf16Loc(n.End())
	aw.rb.sites = append(aw.rb.sites, Site{
		File:        sf,
		Start:       fmt.Sprintf("%d:%d", sl, sc),
		End:         fmt.Sprintf("%d:%d", el, ec),
		Status:      "resolved",
		Target:      targetDecl.ID,
		Description: targetDecl.Name,
		Kind:        kind,
		Caller:      caller,
	})
	if caller != "" {
		aw.rb.addEdge(caller, targetDecl.ID, kind)
	}
}

func (aw *unitASTWalker) walkCallExpr(n *ast.CallExpr) {
	if targetObj := resolveCallTarget(aw.u.info, n); targetObj != nil {
		if targetDecl := aw.rb.w.lookupDecl(targetObj.Origin().Pos()); targetDecl != nil {
			aw.recordSiteAndEdge(n, targetDecl, "call")
		}
	}
	aw.walk(n.Fun)
	for _, arg := range n.Args {
		aw.walk(arg)
	}
}

func (aw *unitASTWalker) walkCompositeLit(n *ast.CompositeLit) {
	if n.Type != nil {
		if named := exprNamedType(aw.u.info, n.Type); named != nil && named.Obj() != nil {
			if _, isStruct := named.Underlying().(*types.Struct); isStruct {
				if targetDecl := aw.rb.w.lookupDecl(named.Obj().Pos()); targetDecl != nil {
					aw.recordSiteAndEdge(n, targetDecl, "constructor")
				}
			}
		}
		aw.walk(n.Type)
	}
	for _, el := range n.Elts {
		aw.walk(el)
	}
}

func (aw *unitASTWalker) walkSelectorExpr(n *ast.SelectorExpr) {
	caller := aw.currentCaller()
	sel, ok := aw.u.info.Selections[n]
	if caller != "" && ok && sel.Kind() == types.FieldVal && sel.Obj() != nil {
		if targetDecl := aw.rb.w.lookupDecl(sel.Obj().Pos()); targetDecl != nil {
			sf, sl, sc := aw.rb.w.utf16Loc(n.Pos())
			_, el, ec := aw.rb.w.utf16Loc(n.End())
			ak := "read"
			if aw.isWritten(n) {
				ak = "write"
			}
			aw.rb.addAccess(AccessEdge{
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
	aw.walk(n.X)
}

func (aw *unitASTWalker) walk(node ast.Node) {
	if node == nil {
		return
	}
	switch n := node.(type) {
	case *ast.FuncDecl:
		aw.walkFuncDecl(n)
		return
	case *ast.AssignStmt:
		aw.walkAssignStmt(n)
		return
	case *ast.IncDecStmt:
		aw.walkIncDecStmt(n)
		return
	case *ast.CallExpr:
		aw.walkCallExpr(n)
		return
	case *ast.CompositeLit:
		aw.walkCompositeLit(n)
		return
	case *ast.SelectorExpr:
		aw.walkSelectorExpr(n)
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
			aw.walk(child)
			return false
		}
		return true
	})
}

func (rb *reportBuilder) collectUnitASTActivity(u *pkgUnit) {
	for _, af := range u.astFiles {
		tf := rb.w.fset.File(af.Pos())
		if tf == nil {
			continue
		}
		fileRel := rb.w.fileRel[tf.Name()]
		isTestFile := strings.HasSuffix(fileRel, testFileSuffix)
		if u.isTest && !isTestFile {
			continue
		}
		rb.collectFileImports(u, af, fileRel)
		walker := &unitASTWalker{rb: rb, u: u}
		for _, decl := range af.Decls {
			walker.walk(decl)
		}
	}
}

func lessDiagnostic(a, b Diagnostic) bool {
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
}

func lessSite(a, b Site) bool {
	if a.File != b.File {
		return a.File < b.File
	}
	if a.Start != b.Start {
		return a.Start < b.Start
	}
	if a.End != b.End {
		return a.End < b.End
	}
	return a.Target < b.Target
}

func lessPair(fromA, toA, fromB, toB string) bool {
	if fromA != fromB {
		return fromA < fromB
	}
	return toA < toB
}

func lessTriple(a1, a2, a3, b1, b2, b3 string) bool {
	if a1 != b1 {
		return a1 < b1
	}
	if a2 != b2 {
		return a2 < b2
	}
	return a3 < b3
}

func lessMethodImpl(a, b MethodImplEdge) bool {
	if a.From != b.From {
		return a.From < b.From
	}
	if a.To != b.To {
		return a.To < b.To
	}
	if a.StructID != b.StructID {
		return a.StructID < b.StructID
	}
	return a.Interface < b.Interface
}

func (rb *reportBuilder) sortAll() {
	sort.Slice(rb.w.diagnostics, func(i, j int) bool {
		return lessDiagnostic(rb.w.diagnostics[i], rb.w.diagnostics[j])
	})
	sort.Slice(rb.w.declarations, func(i, j int) bool {
		return rb.w.declarations[i].ID < rb.w.declarations[j].ID
	})
	sort.Slice(rb.sites, func(i, j int) bool { return lessSite(rb.sites[i], rb.sites[j]) })
	sort.Slice(rb.edges, func(i, j int) bool {
		return lessPair(rb.edges[i].From, rb.edges[i].To, rb.edges[j].From, rb.edges[j].To)
	})
	sort.Slice(rb.heritage, func(i, j int) bool {
		return lessTriple(
			rb.heritage[i].From, rb.heritage[i].To, rb.heritage[i].Kind,
			rb.heritage[j].From, rb.heritage[j].To, rb.heritage[j].Kind,
		)
	})
	sort.Slice(rb.methodImpls, func(i, j int) bool {
		return lessMethodImpl(rb.methodImpls[i], rb.methodImpls[j])
	})
	sort.Slice(rb.imports, func(i, j int) bool {
		return lessPair(rb.imports[i].From, rb.imports[i].To, rb.imports[j].From, rb.imports[j].To)
	})
	sort.Slice(rb.accesses, func(i, j int) bool {
		return lessTriple(
			rb.accesses[i].From, rb.accesses[i].To, rb.accesses[i].AccessKind,
			rb.accesses[j].From, rb.accesses[j].To, rb.accesses[j].AccessKind,
		)
	})
}

func (w *workspace) buildReport() Report {
	w.indexDeclarations()
	rb := newReportBuilder(w)
	rb.collectEmbeddedHeritage()
	rb.collectStructuralImplements()
	for _, u := range w.allUnits {
		rb.collectUnitASTActivity(u)
	}
	rb.sortAll()

	return Report{
		Producer:     fmt.Sprintf("Go compiler (%s / go/types)", runtime.Version()),
		Root:         w.root,
		Modules:      nonNil(w.modules),
		Diagnostics:  nonNil(w.diagnostics),
		Declarations: nonNil(w.declarations),
		Sites:        nonNil(rb.sites),
		Edges:        nonNil(rb.edges),
		Heritage:     nonNil(rb.heritage),
		MethodImpls:  nonNil(rb.methodImpls),
		Imports:      nonNil(rb.imports),
		Accesses:     nonNil(rb.accesses),
	}
}

func unwrapCallFun(expr ast.Expr) ast.Expr {
	fun := ast.Unparen(expr)
	// Strip generic instantiation fn[T](...)
	switch f := fun.(type) {
	case *ast.IndexExpr:
		return ast.Unparen(f.X)
	case *ast.IndexListExpr:
		return ast.Unparen(f.X)
	}
	return fun
}

func resolveSelectorCall(info *types.Info, selExpr *ast.SelectorExpr) *types.Func {
	if sel, ok := info.Selections[selExpr]; ok {
		if fn, isFn := sel.Obj().(*types.Func); isFn {
			return fn
		}
	}
	if fn, ok := info.Uses[selExpr.Sel].(*types.Func); ok {
		return fn
	}
	return nil
}

func resolveCallTarget(info *types.Info, call *ast.CallExpr) *types.Func {
	if info == nil || call == nil || call.Fun == nil {
		return nil
	}
	fun := unwrapCallFun(call.Fun)
	// Conversions like User(x) or string(b) have tv.IsType() == true
	if tv, ok := info.Types[fun]; ok && tv.IsType() {
		return nil
	}
	switch f := fun.(type) {
	case *ast.Ident:
		if fn, ok := info.Uses[f].(*types.Func); ok {
			return fn
		}
	case *ast.SelectorExpr:
		return resolveSelectorCall(info, f)
	}
	return nil
}

func tupleContainsInvalid(tuple *types.Tuple) bool {
	if tuple == nil {
		return false
	}
	for i := 0; i < tuple.Len(); i++ {
		if typeContainsInvalid(tuple.At(i).Type()) {
			return true
		}
	}
	return false
}

func typeArgsContainInvalid(args *types.TypeList) bool {
	if args == nil {
		return false
	}
	for i := 0; i < args.Len(); i++ {
		if typeContainsInvalid(args.At(i)) {
			return true
		}
	}
	return false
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
		return tupleContainsInvalid(v.Params()) || tupleContainsInvalid(v.Results())
	case *types.Tuple:
		return tupleContainsInvalid(v)
	case *types.Named:
		return typeArgsContainInvalid(v.TypeArgs())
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

func (w *workspace) collectFileImportAliases(file *ast.File) (map[string]string, bool) {
	imports := map[string]string{}
	hasUnresolvedDot := false
	for _, imp := range file.Imports {
		if imp.Path == nil {
			continue
		}
		p := unquoteToken(imp.Path.Value)
		name := ""
		if imp.Name != nil {
			name = imp.Name.Name
		}
		if name == "." {
			if _, local := w.byImport[p]; !local && !isStdlibPath(p) {
				hasUnresolvedDot = true
			}
			continue
		}
		if name == "_" {
			continue
		}
		if name == "" {
			name = goImportLocalQualifier(p)
		}
		imports[name] = p
	}
	return imports, hasUnresolvedDot
}

func (w *workspace) appendFieldListSignature(
	sig []string,
	prefix string,
	fl *ast.FieldList,
	info *types.Info,
	imports map[string]string,
	hasUnresolvedDot bool,
) ([]string, bool) {
	if fl == nil {
		return sig, true
	}
	for _, f := range fl.List {
		ts, ok := w.canonicalTypeExpr(info, imports, hasUnresolvedDot, f.Type)
		if !ok {
			return nil, false
		}
		count := len(f.Names)
		if count == 0 {
			count = 1
		}
		for i := 0; i < count; i++ {
			sig = append(sig, prefix+ts)
		}
	}
	return sig, true
}

func (w *workspace) canonicalInvalidSignature(pos token.Pos) ([]string, bool) {
	fi, ok := w.funcAstByPos[pos]
	if !ok || fi.ftype == nil || fi.file == nil || fi.unit == nil {
		return nil, false
	}
	imports, hasUnresolvedDot := w.collectFileImportAliases(fi.file)
	sig, ok := w.appendFieldListSignature(nil, "P:", fi.ftype.Params, fi.unit.info, imports, hasUnresolvedDot)
	if !ok {
		return nil, false
	}
	return w.appendFieldListSignature(sig, "R:", fi.ftype.Results, fi.unit.info, imports, hasUnresolvedDot)
}

func signaturesMatch(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func (w *workspace) methodPairCompatible(im *types.Func, mset *types.MethodSet) bool {
	sel := mset.Lookup(im.Pkg(), im.Name())
	if sel == nil {
		return false
	}
	cmFunc, ok := sel.Obj().(*types.Func)
	if !ok {
		return false
	}
	if !typeContainsInvalid(im.Type()) && !typeContainsInvalid(cmFunc.Type()) {
		return true
	}
	iSig, ok1 := w.canonicalInvalidSignature(im.Origin().Pos())
	cSig, ok2 := w.canonicalInvalidSignature(cmFunc.Origin().Pos())
	return ok1 && ok2 && signaturesMatch(iSig, cSig)
}

func (w *workspace) methodsCompatibleWithInvalidGuard(iface *types.Interface, mset *types.MethodSet) bool {
	for i := 0; i < iface.NumMethods(); i++ {
		if !w.methodPairCompatible(iface.Method(i), mset) {
			return false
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
