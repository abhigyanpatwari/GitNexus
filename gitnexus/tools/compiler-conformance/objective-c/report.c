#include <clang-c/Index.h>
#include <stdio.h>
#include <stdlib.h>

static unsigned offset(CXSourceLocation location) {
  unsigned result;
  clang_getSpellingLocation(location, NULL, NULL, NULL, &result);
  return result;
}

static void location(CXSourceLocation position) {
  CXFile file;
  unsigned start;
  clang_getSpellingLocation(position, &file, NULL, NULL, &start);
  if (!file) {
    fprintf(stderr, "Expected a source location\n");
    exit(1);
  }
  CXString name = clang_getFileName(file);
  printf("%s\t%u", clang_getCString(name), start);
  clang_disposeString(name);
}

static enum CXChildVisitResult visit(CXCursor cursor, CXCursor parent, CXClientData data) {
  (void)parent;
  enum CXCursorKind kind = clang_getCursorKind(cursor);
  int method = kind == CXCursor_ObjCInstanceMethodDecl || kind == CXCursor_ObjCClassMethodDecl;
  int function = kind == CXCursor_FunctionDecl && clang_isCursorDefinition(cursor);
  int callable = method || function;
  // A global initializer has no method or function to own a CALLS edge.
  if (!callable && (kind != CXCursor_ObjCMessageExpr || !data)) return CXChildVisit_Recurse;

  CXSourceRange range = clang_getCursorExtent(cursor);
  CXString selector = clang_getCursorSpelling(cursor);
  CXCursor target = callable ? cursor : clang_getCursorReferenced(cursor);
  CXString usr = clang_getCursorUSR(target);
  const char *record = "message";
  if (method) {
    record = "method";
  } else if (function) {
    record = "function";
  }
  printf("%s\t", record);
  location(clang_getRangeStart(range));
  printf("\t%u\t%s\t%s\t", offset(clang_getRangeEnd(range)), clang_getCString(selector),
         clang_Cursor_isNull(target) ? "" : clang_getCString(usr));

  if (callable) {
    printf("%u\n", clang_isCursorDefinition(cursor));
    clang_visitChildren(cursor, visit, &usr);
  } else {
    printf("%s\n", clang_getCString(*(CXString *)data));
  }
  clang_disposeString(usr);
  clang_disposeString(selector);
  return callable ? CXChildVisit_Continue : CXChildVisit_Recurse;
}

int main(int argc, char **argv) {
  if (argc != 2) return 1;
  CXIndex index = clang_createIndex(0, 0);
  const char *flags[] = {"-Wno-objc-root-class", "-Werror"};
  CXTranslationUnit unit = clang_parseTranslationUnit(
      index, argv[1], flags, sizeof(flags) / sizeof(flags[0]), NULL, 0, CXTranslationUnit_None);
  if (!unit) {
    fprintf(stderr, "Failed to parse %s\n", argv[1]);
    clang_disposeIndex(index);
    return 1;
  }
  for (unsigned i = 0; i < clang_getNumDiagnostics(unit); ++i) {
    CXDiagnostic diagnostic = clang_getDiagnostic(unit, i);
    CXString text = clang_getDiagnosticSpelling(diagnostic);
    printf("diagnostic\t");
    location(clang_getDiagnosticLocation(diagnostic));
    printf("\t%s\n", clang_getCString(text));
    clang_disposeString(text);
    clang_disposeDiagnostic(diagnostic);
  }
  clang_visitChildren(clang_getTranslationUnitCursor(unit), visit, NULL);
  clang_disposeTranslationUnit(unit);
  clang_disposeIndex(index);
  return 0;
}
