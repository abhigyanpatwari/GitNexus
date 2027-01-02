import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import {
  compilePatterns,
  runCompiledPatterns,
  type LanguagePatterns,
} from '../tree-sitter-scanner.js';
import type { GrpcDetection, GrpcLanguagePlugin } from './types.js';

/**
 * Java gRPC plugin. Detects:
 *   - Provider: classes extending `XxxServiceGrpc.XxxServiceImplBase`
 *     (with or without a `@GrpcService` annotation; the annotation
 *     only affects confidence labelling in the original regex version
 *     — here we emit a single detection per class and pick the source
 *     label based on whether the annotation is present).
 *   - Consumer: calls of the stub factories of `XxxServiceGrpc`: `newStub(ch)`,
 *     `newBlockingStub(ch)`, `newBlockingV2Stub(ch)` and `newFutureStub(ch)`.
 */

const IMPL_BASE_RE = /^(\w+)ImplBase$/;
const GRPC_SUFFIX_RE = /^(\w+)Grpc$/;

// Classes extending `ScopedType.ScopedType` where the inner name ends
// in ImplBase. Covers `XxxServiceGrpc.XxxServiceImplBase`.
// Note: tree-sitter-java's `scoped_type_identifier` exposes its two
// segments as positional `type_identifier` children, NOT as named
// `scope:`/`name:` fields. We match positionally here and rely on the
// grammar's left-to-right ordering: first child = outer, second = inner.
const SCOPED_IMPL_BASE_PATTERNS = compilePatterns({
  name: 'java-grpc-scoped-impl-base',
  language: Java,
  patterns: [
    {
      meta: {},
      query: `
        (class_declaration
          name: (identifier) @class_name
          superclass: (superclass
            (scoped_type_identifier
              (type_identifier) @outer
              (type_identifier) @inner (#match? @inner "ImplBase$")))) @class
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// Classes extending a simple `XxxImplBase` identifier (no scope).
const PLAIN_IMPL_BASE_PATTERNS = compilePatterns({
  name: 'java-grpc-plain-impl-base',
  language: Java,
  patterns: [
    {
      meta: {},
      query: `
        (class_declaration
          name: (identifier) @class_name
          superclass: (superclass
            (type_identifier) @plain_type (#match? @plain_type "ImplBase$"))) @class
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// gRPC stub factories: `XxxGrpc.newStub(ch)`, `XxxGrpc.newBlockingStub(ch)`,
// `XxxGrpc.newBlockingV2Stub(ch)` and `XxxGrpc.newFutureStub(ch)`.
const STUB_PATTERNS = compilePatterns({
  name: 'java-grpc-stub',
  language: Java,
  patterns: [
    {
      meta: {},
      query: `
        (method_invocation
          object: (identifier) @grpc_cls
          name: (identifier) @method (#match? @method "^new(Blocking|BlockingV2|Future)?Stub$")
          arguments: (argument_list) @arguments)
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// `import <pkg>.<XxxGrpc>;` — captures the proto package of the
// imported gRPC class (e.g. `cn.unipus.ucf.admin.proto.client.service`
// for `import cn.unipus.ucf.admin.proto.client.service.ContentRpcServiceGrpc`).
// Used by `scan` to build a per-file `XxxGrpc → fullPackage` map so
// consumer-side detections can carry a fully-qualified contract id
// even when the consumer repo does not contain any `.proto` files.
//
// `import static …` is excluded by tree-sitter shape: the `name:`
// field is only present on the non-static form. `import w.x.*;` is
// also excluded for the same reason — wildcard imports have an
// `asterisk` child instead of a named identifier.
const GRPC_CLASS_IMPORT_PATTERNS = compilePatterns({
  name: 'java-grpc-class-import',
  language: Java,
  patterns: [
    {
      meta: {},
      query: `
        (import_declaration
          (scoped_identifier
            scope: (_) @import_pkg
            name: (identifier) @import_name (#match? @import_name "Grpc$")))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

/**
 * Check whether a `class_declaration` node has a `@GrpcService`
 * annotation in its modifiers list. In tree-sitter-java, class-level
 * annotations live under `(class_declaration (modifiers (marker_annotation|annotation)))`.
 */
function hasGrpcServiceAnnotation(classNode: Parser.SyntaxNode): boolean {
  for (let i = 0; i < classNode.namedChildCount; i++) {
    const child = classNode.namedChild(i);
    if (!child || child.type !== 'modifiers') continue;
    for (let j = 0; j < child.namedChildCount; j++) {
      const mod = child.namedChild(j);
      if (!mod) continue;
      if (mod.type !== 'marker_annotation' && mod.type !== 'annotation') continue;
      const nameNode = mod.childForFieldName('name');
      if (nameNode?.text === 'GrpcService') return true;
    }
  }
  return false;
}

/**
 * Given the inner type_identifier text like `AuthServiceImplBase`,
 * return the service name (`AuthService`), or null if the text
 * doesn't end in `ImplBase`.
 */
function extractServiceFromImplBase(text: string): string | null {
  const m = IMPL_BASE_RE.exec(text);
  if (!m) return null;
  // Strip a trailing `Grpc` on the service name too — the original
  // regex replaces `Grpc$` on the extracted prefix.
  return m[1].replace(/Grpc$/, '');
}

function parameterShadows(scope: Parser.SyntaxNode, name: string) {
  const params = scope.childForFieldName('parameters');
  if (!params) return false;
  if (params.type === 'identifier') return params.text === name;
  return params.namedChildren.some(
    (param) =>
      (param.type === 'identifier' ? param : param.childForFieldName('name'))?.text === name,
  );
}

function hasLocalDeclaration(scope: Parser.SyntaxNode, receiver: Parser.SyntaxNode) {
  for (const statement of scope.namedChildren) {
    if (statement.startIndex >= receiver.startIndex) break;
    if (statement.type !== 'local_variable_declaration') continue;
    if (
      statement.namedChildren.some(
        (part) =>
          part.type === 'variable_declarator' &&
          part.startIndex < receiver.startIndex &&
          part.childForFieldName('name')?.text === receiver.text,
      )
    )
      return true;
  }
  return false;
}

function scopeShadows(scope: Parser.SyntaxNode, receiver: Parser.SyntaxNode) {
  const name = receiver.text;
  const matches = (node: Parser.SyntaxNode) => node.childForFieldName('name')?.text === name;
  switch (scope.type) {
    case 'class_body':
    case 'interface_body':
    case 'enum_body':
      return scope.namedChildren.some(
        (field) =>
          ['field_declaration', 'constant_declaration'].includes(field.type) &&
          field.childrenForFieldName('declarator').some(matches),
      );
    case 'catch_clause':
      return scope.namedChildren.some(
        (node) => node.type === 'catch_formal_parameter' && matches(node),
      );
    case 'enhanced_for_statement':
      return (
        matches(scope) &&
        (scope.childForFieldName('body')?.startIndex ?? Infinity) <= receiver.startIndex
      );
    case 'try_with_resources_statement': {
      // Resource bindings do not extend into catch or finally.
      const body = scope.childForFieldName('body');
      if (!body || receiver.startIndex >= body.endIndex) return false;
      return scope
        .childForFieldName('resources')
        ?.namedChildren.some((node) => node.startIndex < receiver.startIndex && matches(node));
    }
    default:
      return false;
  }
}

function shadowsStubFactory(receiver: Parser.SyntaxNode) {
  // A local class or anonymous method can capture bindings in outer methods.
  for (let scope = receiver.parent; scope; scope = scope.parent) {
    if (parameterShadows(scope, receiver.text) || scopeShadows(scope, receiver)) return true;
    if (
      ['block', 'constructor_body', 'for_statement'].includes(scope.type) &&
      hasLocalDeclaration(scope, receiver)
    )
      return true;
  }
  return false;
}

export const JAVA_GRPC_PLUGIN: GrpcLanguagePlugin = {
  name: 'java-grpc',
  language: Java,
  scan(tree) {
    const out: GrpcDetection[] = [];
    const emittedClassIds = new Set<number>();

    // ─── Build per-file gRPC class import map ───────────────────────
    // Maps `XxxGrpc` (short class name) → fully-qualified proto package
    // (e.g. `cn.unipus.ucf.admin.proto.client.service`). Used below to
    // tag both provider and consumer detections with a `protoPackage`
    // so the orchestrator can build a fully-qualified contract id
    // without depending on the current repo carrying any `.proto`
    // files. This is the key fix for client-jar consumer repos.
    //
    // Same-short-name disambiguation: when two distinct `import` lines
    // bring different `XxxGrpc` classes from different packages into
    // the same file (rare for grpc — the second import would be a
    // compile error in Java), the last one wins. Java's compiler
    // forbids that case so we don't bother modelling it.
    const grpcClassImports = new Map<string, string>();
    for (const match of runCompiledPatterns(GRPC_CLASS_IMPORT_PATTERNS, tree)) {
      const pkgNode = match.captures.import_pkg;
      const nameNode = match.captures.import_name;
      if (!pkgNode || !nameNode) continue;
      grpcClassImports.set(nameNode.text, pkgNode.text);
    }

    /**
     * Resolve the fully-qualified proto package for a short service
     * name in this file. Looks up `<serviceName>Grpc` in the import
     * map; returns `undefined` when the class is referenced via a
     * fully-qualified name on every call site (no import line) or
     * when only a wildcard import is present. The orchestrator falls
     * back to the per-repo proto map in that case, preserving the
     * pre-fix behaviour.
     */
    const protoPackageFor = (serviceName: string): string | undefined =>
      grpcClassImports.get(`${serviceName}Grpc`);

    // ─── Providers: scoped form (`...Grpc.XxxImplBase`) ─────────────
    for (const match of runCompiledPatterns(SCOPED_IMPL_BASE_PATTERNS, tree)) {
      const classNode = match.captures.class;
      const innerNode = match.captures.inner;
      if (!classNode || !innerNode) continue;
      const serviceName = extractServiceFromImplBase(innerNode.text);
      if (!serviceName) continue;
      emittedClassIds.add(classNode.id);
      const annotated = hasGrpcServiceAnnotation(classNode);
      const protoPackage = protoPackageFor(serviceName);
      out.push({
        role: 'provider',
        serviceName,
        symbolName: serviceName,
        source: annotated ? 'java_grpc_service' : 'java_impl_base',
        confidenceWithProto: 0.8,
        confidenceWithoutProto: 0.65,
        ...(protoPackage ? { protoPackage } : {}),
      });
    }

    // ─── Providers: plain form (`XxxImplBase`) ──────────────────────
    for (const match of runCompiledPatterns(PLAIN_IMPL_BASE_PATTERNS, tree)) {
      const classNode = match.captures.class;
      const plainNode = match.captures.plain_type;
      if (!classNode || !plainNode) continue;
      if (emittedClassIds.has(classNode.id)) continue;
      const serviceName = extractServiceFromImplBase(plainNode.text);
      if (!serviceName) continue;
      emittedClassIds.add(classNode.id);
      const annotated = hasGrpcServiceAnnotation(classNode);
      const protoPackage = protoPackageFor(serviceName);
      out.push({
        role: 'provider',
        serviceName,
        symbolName: serviceName,
        source: annotated ? 'java_grpc_service' : 'java_impl_base',
        confidenceWithProto: 0.8,
        confidenceWithoutProto: 0.65,
        ...(protoPackage ? { protoPackage } : {}),
      });
    }

    // ─── Consumers: `XxxGrpc.newStub(...)`, `newBlockingStub(...)`, … ─
    for (const match of runCompiledPatterns(STUB_PATTERNS, tree)) {
      const grpcClsNode = match.captures.grpc_cls;
      if (!grpcClsNode) continue;
      const grpcMatch = GRPC_SUFFIX_RE.exec(grpcClsNode.text);
      if (!grpcMatch) continue;
      if (shadowsStubFactory(grpcClsNode)) continue;
      // All generated factories take a single Channel. Ignore comments around it.
      const args = match.captures.arguments.namedChildren.filter((node) => !node.isExtra);
      if (args.length !== 1) continue;
      const serviceName = grpcMatch[1];
      const protoPackage = protoPackageFor(serviceName);
      out.push({
        role: 'consumer',
        serviceName,
        symbolName: `${serviceName}Stub`,
        source: 'java_stub',
        confidenceWithProto: 0.75,
        confidenceWithoutProto: 0.55,
        ...(protoPackage ? { protoPackage } : {}),
      });
    }

    return out;
  },
};
