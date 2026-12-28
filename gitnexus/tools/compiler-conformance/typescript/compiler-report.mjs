import { declaredCallback } from './declared-callbacks.mjs';
import { compilerPath } from '../toolchain.mjs';
import { callbackEvidence } from './callback-publication.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { compareCodeUnits } from '../compare.mjs';
import {
  aliasInvocation,
  callableClassField,
  callableFieldBody,
  declarationKey,
  diagnosticKey,
  invocationBase,
  isConstVariable,
  isMemberInvocation,
  position,
  programDiagnostics,
  relative,
  sourceRange,
  startOfDeclaration,
  unwrapExpression,
} from '../native/typescript.mjs';
import { compilerImportTrace } from './import-trace.mjs';
import { withWorkspacePackages } from './workspace.mjs';
import { existsSync, globSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { API, SignatureKind, SymbolFlags, TypeFlags } from 'typescript/sync';
import { SyntaxKind } from 'typescript/ast';

export { sourceRange };

export const graphRelations = [
  'CALLS',
  'USES',
  'IMPORTS',
  'EXTENDS',
  'IMPLEMENTS',
  'METHOD_OVERRIDES',
  'METHOD_IMPLEMENTS',
];
export const relations = [
  ...graphRelations,
  'CALLABLE_PROPERTIES',
  'FUNCTION_VALUES',
  'PROPERTY_READS',
  'PROPERTY_WRITES',
  'TYPE_PARAMETER_USES',
  'CLASS_TYPE_PARAMETERS',
  'PARAMETER_CALLS',
  'VARIABLE_READS',
  'DECLARATIONS',
  'HAS_METHOD',
  'METHOD_FACTS',
  'REJECTED_CALLS',
];

export function emptyReport() {
  return Object.fromEntries(relations.map((relation) => [relation, { sites: [], edges: [] }]));
}

function declarationName(node, checker) {
  if (node.name) return declarationKey(node.name, checker);
  if (node.modifiers?.some((modifier) => modifier.kind === SyntaxKind.DefaultKeyword))
    return 'default';
}

function identity(root, node) {
  const source = node.getSourceFile();
  if (node.kind === SyntaxKind.SourceFile) return relative(root, source);
  return relative(root, source) + '#' + position(source, startOfDeclaration(node));
}

// A TypeScript callable has one runtime method even when its signatures
// occupy different lines. Keep the selected declaration in the site report.
function graphIdentity(root, node, project, callSource = false) {
  if (node.kind === SyntaxKind.Constructor)
    return JSON.stringify([
      identity(root, node.parent),
      false,
      'constructor',
      ...(callSource ? [identity(root, node)] : []),
    ]);
  const field = callableClassField(node);
  if (
    field ||
    node.kind === SyntaxKind.MethodDeclaration ||
    node.kind === SyntaxKind.GetAccessor ||
    node.kind === SyntaxKind.SetAccessor ||
    node.kind === SyntaxKind.MethodSignature
  ) {
    const member = field ?? node;
    // A merged interface or an object literal identifies a method by its declaration.
    if (
      member.parent.kind === SyntaxKind.InterfaceDeclaration ||
      member.parent.kind === SyntaxKind.ObjectLiteralExpression
    )
      return identity(root, node);
    const owner =
      member.parent.kind === SyntaxKind.TypeLiteral &&
      member.parent.parent.kind === SyntaxKind.TypeAliasDeclaration
        ? member.parent.parent
        : member.parent;
    const isStatic =
      member.modifiers?.some((modifier) => modifier.kind === SyntaxKind.StaticKeyword) ?? false;
    return JSON.stringify([
      identity(root, owner),
      isStatic,
      declarationName(member, project.checker),
      // The signature target may be shared. The body making this call is exact,
      // including a getter and setter with the same name and receiver side.
      ...(callSource ? [identity(root, node)] : []),
    ]);
  }
  // A call binds to a signature, but its runtime edge belongs to the unique
  // implementation. Keep the selected signature's position in CALLS.sites.
  return identity(root, callableDeclaration(node, project));
}

function callableDeclaration(node, project) {
  if (node.kind !== SyntaxKind.FunctionDeclaration || !node.name || node.body) return node;
  const signatures = project.checker.getSymbolAtLocation(node.name)?.declarations;
  if (!signatures || signatures.length <= 1) return node;
  const functions = signatures
    .map((ref) => ref.resolve(project))
    .filter((decl) => decl?.kind === SyntaxKind.FunctionDeclaration);
  const bodies = functions.filter((decl) => decl.body);
  if (bodies.length === 1) return bodies[0];
  if (!bodies.length && functions.length && enclosingCaller(node).kind === SyntaxKind.SourceFile)
    return functions[0];
  return node;
}

// A conditional can select two structurally identical functions. The checker
// chooses one signature for the call, even if both bodies are reachable.
function callableBranches(initializer, checker) {
  const value = unwrapExpression(initializer);
  if (value?.kind === SyntaxKind.ConditionalExpression) {
    const condition = unwrapExpression(value.condition);
    if (condition.kind !== SyntaxKind.Identifier) return;
    const test = checker.getTypeAtLocation(condition);
    if (test?.flags & TypeFlags.Boolean) return [value.whenTrue, value.whenFalse];
    return;
  }
  if (value?.kind !== SyntaxKind.BinaryExpression) return;
  const arms = [];
  let left = value;
  while (left.kind === SyntaxKind.BinaryExpression) {
    const op = left.operatorToken.kind;
    if (op !== SyntaxKind.QuestionQuestionToken && op !== SyntaxKind.BarBarToken) return;
    const type = checker.getTypeAtLocation(left.left);
    if (
      !type?.isUnionType() ||
      !type.getTypes().some((part) => part.flags & (TypeFlags.Null | TypeFlags.Undefined))
    )
      return;
    arms.push(left.right);
    left = unwrapExpression(left.left);
  }
  arms.push(left);
  return arms;
}

function enclosingCaller(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (
      [
        SyntaxKind.FunctionDeclaration,
        SyntaxKind.FunctionExpression,
        SyntaxKind.ArrowFunction,
        SyntaxKind.MethodDeclaration,
        SyntaxKind.GetAccessor,
        SyntaxKind.SetAccessor,
        SyntaxKind.MethodSignature,
        SyntaxKind.Constructor,
        SyntaxKind.ClassDeclaration,
        SyntaxKind.InterfaceDeclaration,
        SyntaxKind.TypeAliasDeclaration,
        SyntaxKind.JSTypeAliasDeclaration,
        SyntaxKind.SourceFile,
      ].includes(parent.kind)
    ) {
      return parent;
    }
  }
  throw new Error('No source caller for ' + node.getText());
}

function symbolDeclaration(symbol, project) {
  return (symbol?.valueDeclaration ?? symbol?.declarations[0])?.resolve(project);
}

export function compilerReport(root, expectedDiagnostics = [], inventory = false, options = {}) {
  return withWorkspacePackages(root, (projectRoot) => {
    const result = { ...emptyReport(), publishedCalls: [], uncheckedMemberSites: [] };
    const diagnostics = [];
    const configs = new Set(
      (options.projects ?? ['tsconfig.json']).map((file) => path.join(projectRoot, file)),
    );
    if (options.projects) {
      for (const config of configs)
        assert.ok(existsSync(config), 'Missing compiler project ' + config);
    }
    for (const config of configs) {
      reportProject(
        projectRoot,
        config,
        { configs, result, diagnostics },
        { ...options, inventory },
      );
    }
    assert.deepEqual(
      diagnostics.toSorted(compareCodeUnits),
      expectedDiagnostics.toSorted(compareCodeUnits),
      'TypeScript diagnostics for ' + root,
    );
    return result;
  });
}

function collectDiagnostics(root, program, diagnostics) {
  const erasedValueUses = new Map();
  const nonCallableExpressions = new Set();
  const rejectedMemberNames = new Set();
  for (const diagnostic of programDiagnostics(program)) {
    if (diagnostic.code === 2349 || diagnostic.code === 2339) {
      const span = JSON.stringify([diagnostic.fileName, diagnostic.pos, diagnostic.end]);
      if (diagnostic.code === 2349) nonCallableExpressions.add(span);
      rejectedMemberNames.add(span);
    }
    if (diagnostic.code === 1361 || diagnostic.code === 1362) {
      const positions = erasedValueUses.get(diagnostic.fileName) ?? new Set();
      positions.add(diagnostic.pos);
      erasedValueUses.set(diagnostic.fileName, positions);
    }
    const file = diagnostic.fileName && program.getSourceFile(diagnostic.fileName);
    if (!file) {
      diagnostics.push('project TS' + diagnostic.code);
      continue;
    }
    diagnostics.push(diagnosticKey(root, file, diagnostic));
  }
  return { erasedValueUses, nonCallableExpressions, rejectedMemberNames };
}

function reportProject(
  root,
  localConfig,
  { configs, result, diagnostics },
  { inventory, methodFacts, propertyAccess, onSourceFile },
) {
  const scratch = existsSync(localConfig)
    ? undefined
    : mkdtempSync(path.join(tmpdir(), 'gitnexus-ts-config-'));
  const config = scratch ? path.join(scratch, 'tsconfig.json') : localConfig;
  const api = new API({ cwd: root });
  try {
    if (scratch) {
      const files = globSync('**/*.{ts,tsx,mts,cts}', {
        cwd: root,
        exclude: ['**/node_modules/**'],
      }).map((file) => path.join(root, file));
      writeFileSync(
        path.join(scratch, 'tsconfig.json'),
        JSON.stringify({
          files,
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            jsx: 'preserve',
            strict: true,
            noEmit: true,
            types: [],
          },
        }),
        { flag: 'wx' },
      );
    }
    const project = api.createSnapshot({ openProjects: [config] }).getConfiguredProject(config);
    assert.ok(project, 'TypeScript failed to open ' + config);
    const { checker, program } = project;
    const files = new Set(
      program.getSourceFileNames().filter((file) => {
        const relativePath = path.relative(root, file);
        return (
          relativePath &&
          !path.isAbsolute(relativePath) &&
          relativePath.split(path.sep)[0] !== '..' &&
          !relativePath.split(path.sep).includes('node_modules')
        );
      }),
    );
    // The native API opens one configured project. Ask the compiler for its
    // resolved references so a solution opens each member exactly once.
    let references = [];
    if (!scratch) {
      const cli = compilerPath('tsc');
      const shown = JSON.parse(
        execFileSync(process.execPath, [cli, '--project', config, '--showConfig'], {
          encoding: 'utf8',
        }),
      );
      references = shown.references ?? [];
      for (const reference of references) {
        const entry = path.resolve(path.dirname(config), reference.path);
        configs.add(statSync(entry).isDirectory() ? path.join(entry, 'tsconfig.json') : entry);
      }
    }
    assert.ok(files.size || references.length, 'Empty TypeScript project ' + config);
    const { erasedValueUses, nonCallableExpressions, rejectedMemberNames } = collectDiagnostics(
      root,
      program,
      diagnostics,
    );

    let importTrace;
    function importedDeclaration(literal) {
      const declaration = symbolDeclaration(checker.getSymbolAtLocation(literal), project);
      if (declaration || !literal.text?.startsWith('.')) return declaration;
      importTrace ??= compilerImportTrace(root, config);
      const target = importTrace
        .get(path.resolve(literal.getSourceFile().fileName))
        ?.get(literal.text);
      return target && program.getSourceFile(target);
    }

    function edge(kind, from, to, site) {
      if (!to || !files.has(to.getSourceFile().fileName)) return;
      const caller = graphIdentity(root, from, project, kind === 'CALLS');
      const target = graphIdentity(root, to, project);
      result[kind].edges.push({ from: caller, to: target });
      if (site) {
        const binding = {
          ...sourceRange(root, site),
          status: 'resolved',
          target: identity(root, to),
        };
        if (kind !== 'CALLS') {
          binding.owner = caller;
          // Overloads can share a graph method. Accessors have distinct bodies.
          if (
            from.kind === SyntaxKind.GetAccessor ||
            from.kind === SyntaxKind.SetAccessor ||
            (from.kind === SyntaxKind.MethodDeclaration &&
              checker.getSymbolAtLocation(from.name)?.declarations.length === 1)
          )
            binding.ownerDeclaration = identity(root, from);
        }
        result[kind].sites.push(binding);
        if (kind === 'CALLS') {
          const member = isMemberInvocation(site);
          const alias = !member && aliasInvocation(site, project, root);
          result.publishedCalls.push({
            ...binding,
            caller,
            target,
            ...(member && { member }),
            ...(alias && { alias }),
          });
        }
      }
    }

    // A bodyless type may describe the optional override. Its declaration
    // must be selected by the checker and used by the exact property.
    function optionalCallback(arm, selected) {
      if (
        arm.kind !== SyntaxKind.PropertyAccessExpression ||
        selected.kind !== SyntaxKind.FunctionType ||
        selected.parent.kind !== SyntaxKind.TypeAliasDeclaration
      )
        return;
      const symbol = checker.getSymbolAtLocation(arm.name);
      const property = resolveAliasDeclaration(symbol);
      if (
        property?.kind !== SyntaxKind.PropertySignature ||
        !(symbol.flags & SymbolFlags.Optional) ||
        property.type?.kind !== SyntaxKind.TypeReference
      )
        return;
      const name = property.type.typeName;
      const alias = resolveAliasDeclaration(checker.getSymbolAtLocation(name), SymbolFlags.Type);
      if (!alias || identity(root, alias) !== identity(root, selected.parent)) return;
      return { ...sourceRange(root, name), target: identity(root, alias) };
    }

    function branchFunction(arm) {
      if (arm.kind !== SyntaxKind.Identifier || isErasedValueUse(arm)) return;
      const fn = resolveAliasDeclaration(checker.getSymbolAtLocation(arm));
      if (
        fn?.kind !== SyntaxKind.FunctionDeclaration ||
        !fn.body ||
        !files.has(fn.getSourceFile().fileName)
      )
        return;
      const type = checker.getTypeAtLocation(arm);
      const signatures = type && checker.getSignaturesOfType(type, SignatureKind.Call);
      const declaration = signatures?.length === 1 && signatures[0].declaration?.resolve(project);
      if (declaration && identity(root, declaration) === identity(root, fn))
        return identity(root, fn);
    }

    function recordCallableChoice(node, variable, selected) {
      if (
        variable.type ||
        variable.name.kind !== SyntaxKind.Identifier ||
        !files.has(selected.getSourceFile().fileName)
      )
        return;
      const branches = callableBranches(variable.initializer, checker);
      if (!branches) return;
      const alias = sourceRange(root, variable.name);
      const site = sourceRange(root, node);
      const signature = identity(root, selected);
      const targets = new Set();
      const origins = [];
      const uses = [];
      for (const branch of branches) {
        const arm = unwrapExpression(branch);
        const target = branchFunction(arm);
        if (target) targets.add(target);
        else {
          const use = optionalCallback(arm, selected);
          if (!use) return;
          uses.push(use);
        }
        const name = target ? arm : arm.name;
        origins.push({
          site,
          alias,
          source: sourceRange(root, name),
          name: name.text,
          kind: target ? 'binding' : 'property',
        });
      }
      if (!targets.size || (!targets.has(signature) && !uses.length)) return;
      result.callableChoices ??= [];
      result.callableChoices.push({ site, alias, signature, origins, uses, targets: [...targets] });
    }

    const callback = callbackEvidence(root, project, (body) =>
      graphIdentity(root, enclosingCaller(body), project, true),
    );
    function recordCallback(node, caller, variable, selected, member, signatureCallee) {
      if (!selected || !files.has(selected.getSourceFile().fileName)) return;
      if (signatureCallee && selected.kind === SyntaxKind.FunctionType) {
        const declaration = declaredCallback(root, project, node, signatureCallee, selected);
        if (declaration) {
          result.declaredCallbacks ??= [];
          result.declaredCallbacks.push(declaration);
        }
      }
      const evidence = callback(node, caller, variable, selected, member);
      if (!evidence) return;
      result.callbacks ??= [];
      result.callbacks.push(evidence);
    }
    function call(node, callee) {
      const caller = enclosingCaller(node);
      const selected = checker.getResolvedSignature(node)?.declaration?.resolve(project);
      const parameter =
        callee.kind === SyntaxKind.Identifier
          ? symbolDeclaration(checker.getSymbolAtLocation(callee), project)
          : undefined;
      if (selected && isConstVariable(parameter)) recordCallableChoice(node, parameter, selected);
      if (parameter?.kind === SyntaxKind.Parameter && parameter.type) {
        result.PARAMETER_CALLS.sites.push({
          ...sourceRange(root, node),
          status: 'resolved',
          target: JSON.stringify([identity(root, parameter.name), parameter.type.getText()]),
        });
      }
      // A signature written on a parameter has no executable declaration.
      // Its identity and spelling are checked at the invocation above.
      const parameterSignature =
        parameter?.kind === SyntaxKind.Parameter &&
        selected?.kind === SyntaxKind.FunctionType &&
        selected.getSourceFile().fileName === parameter.getSourceFile().fileName &&
        parameter.type !== undefined &&
        selected.getStart() >= parameter.type.getStart() &&
        selected.end <= parameter.type.end;
      const property = callee.kind === SyntaxKind.PropertyAccessExpression;
      const key = property ? callee.name : callee.argumentExpression;
      const member = key && symbolDeclaration(checker.getSymbolAtLocation(key), project);
      const body =
        selected?.kind === SyntaxKind.FunctionType || selected?.kind === SyntaxKind.CallSignature
          ? callableFieldBody(member)
          : undefined;
      if (!parameterSignature) {
        edge('CALLS', caller, body ?? selected, node);
        recordCallback(node, caller, parameter, selected, property && member, !body && callee);
      }
      if (
        property &&
        (member?.kind === SyntaxKind.ShorthandPropertyAssignment ||
          member?.kind === SyntaxKind.PropertyAssignment)
      )
        edge('CALLABLE_PROPERTIES', caller, member, node);
      return selected;
    }

    function isMethod(node) {
      return (
        node?.kind === SyntaxKind.MethodDeclaration || node?.kind === SyntaxKind.MethodSignature
      );
    }

    function hasModifier(node, kind) {
      return node.modifiers?.some((modifier) => modifier.kind === kind) ?? false;
    }

    function* baseHierarchy(types) {
      const pending = [...types];
      const seen = new Set();
      for (const type of pending) {
        const symbol = type.getSymbol();
        const declaration = symbolDeclaration(symbol, project);
        if (!declaration || !files.has(declaration.getSourceFile().fileName)) continue;
        const key = identity(root, declaration);
        if (seen.has(key)) continue;
        seen.add(key);
        yield type;
        if (
          declaration.kind === SyntaxKind.InterfaceDeclaration ||
          declaration.kind === SyntaxKind.ClassDeclaration
        ) {
          pending.push(...checker.getBaseTypes(checker.getDeclaredTypeOfSymbol(symbol)));
        }
      }
    }

    function* interfaceContracts(instance) {
      for (const owner of baseHierarchy([instance])) {
        const declaration = symbolDeclaration(owner.getSymbol(), project);
        for (const clause of declaration.heritageClauses ?? []) {
          if (clause.token !== SyntaxKind.ImplementsKeyword) continue;
          yield* baseHierarchy(
            Array.from(clause.types, (base) => checker.getTypeAtLocation(base)).filter(Boolean),
          );
        }
      }
    }

    function propertyBySymbolName(receiver, name) {
      if (!receiver || name === undefined) return undefined;
      // getPropertyOfType accepts a source-level string key. Unique symbols
      // are available through the checker's property symbols on the receiver.
      return (
        checker.getPropertyOfType(receiver, name) ??
        checker.getPropertiesOfType(receiver).find((property) => property.name === name)
      );
    }

    function recordInheritedMethodSelection(node, instance, constructorType) {
      const inherited = new Map();
      for (const base of baseHierarchy(checker.getBaseTypes(instance))) {
        const receiver = constructorType
          ? checker.getTypeOfSymbolAtLocation(base.getSymbol(), node)
          : base;
        for (const member of checker.getPropertiesOfType(receiver)) {
          const declaration = symbolDeclaration(member, project);
          if (!isMethod(declaration)) continue;
          const candidates = inherited.get(member.name) ?? new Set();
          candidates.add(identity(root, declaration));
          inherited.set(member.name, candidates);
        }
      }
      // The graph represents a collision with an edge from the derived owner
      // to the method visible on it. Ask the checker which declaration wins.
      for (const [name, candidates] of inherited) {
        if (candidates.size < 2) continue;
        const selected = symbolDeclaration(
          propertyBySymbolName(constructorType ?? instance, name),
          project,
        );
        if (isMethod(selected) && candidates.has(identity(root, selected))) {
          edge('METHOD_OVERRIDES', node, selected);
        }
      }
    }

    function recordBase(node, base, extendsBase) {
      const classBase = extendsBase && node.kind === SyntaxKind.ClassDeclaration;
      if (classBase && isErasedValueUse(base.expression)) return;
      const type = checker.getTypeAtLocation(base);
      if (!type) return;
      edge(
        extendsBase ? 'EXTENDS' : 'IMPLEMENTS',
        node,
        symbolDeclaration(type.getSymbol(), project),
      );
      if (!classBase) return;
      for (const method of node.members) {
        if (!isMethod(method)) continue;
        const receiver = hasModifier(method, SyntaxKind.StaticKeyword)
          ? checker.getTypeAtLocation(base.expression)
          : type;
        const member = propertyBySymbolName(
          receiver,
          checker.getSymbolAtLocation(method.name)?.name,
        );
        const target = symbolDeclaration(member, project);
        if (isMethod(target)) edge('METHOD_OVERRIDES', node, target);
      }
    }

    function recordMethodImplementations(instance) {
      for (const contract of interfaceContracts(instance)) {
        for (const member of checker.getPropertiesOfType(contract)) {
          const declaration = symbolDeclaration(member, project);
          if (!isMethod(declaration)) continue;
          const implementation = propertyBySymbolName(instance, member.name);
          const method = symbolDeclaration(implementation, project);
          if (
            method?.kind === SyntaxKind.MethodDeclaration &&
            // An inherited class member can be its own witness. The class
            // implements the contract, but the method has no second endpoint.
            method !== declaration &&
            !hasModifier(method, SyntaxKind.AbstractKeyword)
          ) {
            edge('METHOD_IMPLEMENTS', method, declaration);
          }
        }
      }
    }

    function recordHeritage(node) {
      for (const clause of node.heritageClauses ?? []) {
        const extendsBase = clause.token === SyntaxKind.ExtendsKeyword;
        for (const base of clause.types) recordBase(node, base, extendsBase);
      }
      const classSymbol = node.name
        ? checker.getSymbolAtLocation(node.name)
        : checker.getTypeAtLocation(node)?.getSymbol();
      if (!classSymbol) return;
      const instance = checker.getDeclaredTypeOfSymbol(classSymbol);
      recordInheritedMethodSelection(node, instance);
      if (node.kind === SyntaxKind.ClassDeclaration) {
        // Constructors inherit their own set of properties independently of the prototype.
        const constructorType = checker.getTypeOfSymbolAtLocation(classSymbol, node);
        recordInheritedMethodSelection(node, instance, constructorType);
        recordMethodImplementations(instance);
      }
    }

    function isErasedValueUse(expression) {
      return erasedValueUses.get(expression.getSourceFile().fileName)?.has(expression.getStart());
    }

    function rejectedConstruction(expression) {
      const value = unwrapExpression(expression);
      return value?.kind === SyntaxKind.NewExpression && isErasedValueUse(invocationBase(value));
    }

    // The checker continues type-checking after an illegal value use and can
    // return recovery signatures for a receiver initialized by that expression.
    function rejectedCall(node) {
      const receiver = invocationBase(node);
      if (isErasedValueUse(receiver)) return true;
      if (receiver.kind !== SyntaxKind.Identifier) return false;
      const declaration = symbolDeclaration(checker.getSymbolAtLocation(receiver), project);
      return (
        isConstVariable(declaration) &&
        !declaration.type &&
        rejectedConstruction(declaration.initializer)
      );
    }

    // Runtime inference is a separate product contract. Only the method on a
    // const receiver's constructed type may appear as an extra graph binding.
    function constructedMember(access) {
      if (access.expression.kind !== SyntaxKind.Identifier) return undefined;
      const variable = symbolDeclaration(checker.getSymbolAtLocation(access.expression), project);
      if (!isConstVariable(variable)) return undefined;
      let value = variable.initializer;
      while (
        value &&
        [
          SyntaxKind.AsExpression,
          SyntaxKind.TypeAssertionExpression,
          SyntaxKind.ParenthesizedExpression,
          SyntaxKind.NonNullExpression,
        ].includes(value.kind)
      )
        value = value.expression;
      if (value?.kind !== SyntaxKind.NewExpression) return undefined;
      const type = checker.getTypeAtLocation(value);
      const method =
        type && symbolDeclaration(checker.getPropertyOfType(type, access.name.text), project);
      return method?.kind === SyntaxKind.MethodDeclaration &&
        files.has(method.getSourceFile().fileName)
        ? identity(root, method)
        : undefined;
    }

    const declarationLabels = new Map([
      [SyntaxKind.ClassDeclaration, 'Class'],
      [SyntaxKind.InterfaceDeclaration, 'Interface'],
      [SyntaxKind.FunctionDeclaration, 'Function'],
      [SyntaxKind.MethodDeclaration, 'Method'],
      [SyntaxKind.GetAccessor, 'Method'],
      [SyntaxKind.SetAccessor, 'Method'],
      [SyntaxKind.MethodSignature, 'Method'],
      [SyntaxKind.Constructor, 'Method'],
    ]);
    function propertyReference(node) {
      const field = symbolDeclaration(checker.getSymbolAtLocation(node.name), project);
      if (
        field?.kind !== SyntaxKind.PropertyDeclaration &&
        field?.kind !== SyntaxKind.PropertyAssignment &&
        !(
          field?.kind === SyntaxKind.PropertySignature &&
          (field.parent.kind === SyntaxKind.InterfaceDeclaration ||
            (field.parent.kind === SyntaxKind.TypeLiteral &&
              field.parent.parent.kind === SyntaxKind.TypeAliasDeclaration))
        )
      )
        return;
      const parent = node.parent;
      const assignment =
        parent.kind === SyntaxKind.BinaryExpression &&
        parent.left === node &&
        parent.operatorToken.kind >= SyntaxKind.FirstAssignment &&
        parent.operatorToken.kind <= SyntaxKind.LastAssignment;
      const update =
        (parent.kind === SyntaxKind.PostfixUnaryExpression ||
          parent.kind === SyntaxKind.PrefixUnaryExpression) &&
        (parent.operator === SyntaxKind.PlusPlusToken ||
          parent.operator === SyntaxKind.MinusMinusToken);
      const caller = enclosingCaller(node);
      if (assignment || update) edge('PROPERTY_WRITES', caller, field, parent);
      if (!assignment || parent.operatorToken.kind !== SyntaxKind.EqualsToken)
        edge('PROPERTY_READS', caller, field, node);
    }

    function resolveAliasDeclaration(symbol, meaning = SymbolFlags.Value) {
      if (!symbol) return;
      // A local type can share the import name of a value, and vice versa.
      const target =
        symbol.flags & SymbolFlags.Alias && !(symbol.flags & meaning)
          ? checker.getAliasedSymbol(symbol)
          : symbol;
      if (!(target.flags & meaning)) return;
      // A class supplies both meanings even when an interface augments it.
      if (meaning === SymbolFlags.Type && !(target.flags & SymbolFlags.Class)) {
        const type = target.declarations.find(
          ({ kind }) =>
            kind === SyntaxKind.InterfaceDeclaration ||
            kind === SyntaxKind.TypeAliasDeclaration ||
            kind === SyntaxKind.TypeParameter,
        );
        if (type) return type.resolve(project);
      }
      return symbolDeclaration(target, project);
    }

    function recordFunctionValue(node) {
      const shorthand = node.kind === SyntaxKind.ShorthandPropertyAssignment;
      const value = shorthand ? node.name : node.initializer;
      if (value?.kind !== SyntaxKind.Identifier) return;
      const symbol = shorthand
        ? checker.getShorthandAssignmentValueSymbol(node)
        : checker.getSymbolAtLocation(value);
      const target = resolveAliasDeclaration(symbol);
      const callable =
        target?.kind === SyntaxKind.VariableDeclaration ? target.initializer : target;
      if (
        [
          SyntaxKind.FunctionDeclaration,
          SyntaxKind.FunctionExpression,
          SyntaxKind.ArrowFunction,
        ].includes(callable?.kind)
      )
        edge('FUNCTION_VALUES', enclosingCaller(value), callable, value);
    }

    function recordClassParameters(node) {
      if (!node.typeParameters?.length) return;
      result.CLASS_TYPE_PARAMETERS.edges.push({
        from: identity(root, node),
        to: JSON.stringify(
          Array.from(node.typeParameters, (parameter) => [
            parameter.name.text,
            parameter.constraint?.getText() ?? null,
            parameter.defaultType?.getText() ?? null,
          ]),
        ),
      });
    }

    function recordMethodFacts(node) {
      const abstract = hasModifier(node, SyntaxKind.AbstractKeyword);
      result.METHOD_FACTS.edges.push({
        from: graphIdentity(root, node, project),
        to: JSON.stringify([
          abstract,
          hasModifier(node, SyntaxKind.StaticKeyword),
          Array.from(node.parameters ?? [], (parameter) =>
            checker.typeToString(checker.getTypeAtLocation(parameter)),
          ),
          ...(abstract ? [node.type?.getText() ?? null] : []),
        ]),
      });
    }

    function recordDeclaration(node) {
      const variableFunction =
        (node.kind === SyntaxKind.ArrowFunction || node.kind === SyntaxKind.FunctionExpression) &&
        node.parent.kind === SyntaxKind.VariableDeclaration;
      const label = variableFunction ? 'Function' : declarationLabels.get(node.kind);
      if (!label) return;
      const namedDeclaration = variableFunction ? node.parent : node;
      const name =
        node.kind === SyntaxKind.Constructor
          ? 'constructor'
          : declarationName(namedDeclaration, checker);
      if (name === undefined) return;
      const target = graphIdentity(root, node, project);
      result.DECLARATIONS.edges.push({
        from: relative(root, node.getSourceFile()),
        to: label + ':' + name + '@' + target,
      });
      if (label === 'Method')
        result.HAS_METHOD.edges.push({ from: identity(root, node.parent), to: target });
    }

    function recordReturnRead(node) {
      const use = node.expression;
      if (use?.kind !== SyntaxKind.Identifier) return;
      const variable = resolveAliasDeclaration(checker.getSymbolAtLocation(use));
      if (
        (variable?.kind === SyntaxKind.VariableDeclaration ||
          variable?.kind === SyntaxKind.BindingElement) &&
        files.has(variable.getSourceFile().fileName)
      ) {
        result.VARIABLE_READS.sites.push({
          ...sourceRange(root, use),
          status: 'resolved',
          target: identity(root, variable.name),
        });
      }
    }

    function hasDiagnostic(spans, node) {
      return (
        spans.size > 0 &&
        spans.has(JSON.stringify([node.getSourceFile().fileName, node.getStart(), node.end]))
      );
    }

    function recordCall(node) {
      // An erased tag or component can still have a recovery signature.
      // Check its callee so a nested diagnostic cannot reject the outer call.
      const callee = node.tagName ?? node.tag ?? node.expression;
      const rejected =
        (erasedValueUses.size > 0 && rejectedCall(callee)) ||
        hasDiagnostic(nonCallableExpressions, callee);
      if (rejected) {
        result.REJECTED_CALLS.sites.push({
          ...sourceRange(root, node),
          status: 'unresolved',
        });
        return;
      }
      if (node.kind === SyntaxKind.NewExpression) {
        const type = checker.getTypeAtLocation(node);
        edge('CALLS', enclosingCaller(node), symbolDeclaration(type?.getSymbol(), project), node);
        return;
      }
      const deferred =
        callee.kind === SyntaxKind.MetaProperty &&
        callee.keywordToken === SyntaxKind.ImportKeyword &&
        callee.name.text === 'defer';
      if ((callee.kind === SyntaxKind.ImportKeyword || deferred) && node.arguments?.length) {
        edge('IMPORTS', node.getSourceFile(), importedDeclaration(node.arguments[0]));
      }
      const selected = call(node, callee);
      if (!selected && callee.kind === SyntaxKind.PropertyAccessExpression) {
        const site = sourceRange(root, node);
        const constructedTarget =
          node.kind === SyntaxKind.CallExpression ? constructedMember(callee) : undefined;
        // A missing or non-callable member diagnostic can cover just the final name.
        // Keep independently proved constructor targets under their existing check.
        if (!constructedTarget && hasDiagnostic(rejectedMemberNames, callee.name)) {
          result.REJECTED_CALLS.sites.push({ ...site, status: 'unresolved' });
        } else {
          result.uncheckedMemberSites.push({ ...site, constructedTarget });
        }
      }
    }

    function recordTypeReference(node) {
      // TypeScript 7.1 represents interface bases and implemented types as type references.
      // recordHeritage already emits those edges. Their type arguments still count as uses.
      if (node.parent.kind === SyntaxKind.HeritageClause) return;
      const decl = resolveAliasDeclaration(
        checker.getSymbolAtLocation(node.typeName),
        SymbolFlags.Type,
      );
      if (decl?.kind !== SyntaxKind.TypeParameter) {
        edge('USES', enclosingCaller(node), decl, node.typeName);
        return;
      }
      const owner = decl.parent.name ?? decl.parent;
      if (owner) {
        result.TYPE_PARAMETER_USES.sites.push({
          ...sourceRange(root, node.typeName),
          status: 'type-parameter',
          target: identity(root, owner) + '/' + decl.name.getText(),
        });
      }
    }

    function recordImportType(node) {
      if (node.argument.kind === SyntaxKind.LiteralType)
        edge('IMPORTS', node.getSourceFile(), importedDeclaration(node.argument.literal));
      if (node.qualifier && !node.isTypeOf) {
        const type = resolveAliasDeclaration(
          checker.getSymbolAtLocation(node.qualifier),
          SymbolFlags.Type,
        );
        edge('USES', enclosingCaller(node), type, node);
      }
    }

    function visit(node) {
      if (inventory) recordDeclaration(node);
      switch (node.kind) {
        case SyntaxKind.PropertyAssignment:
        case SyntaxKind.ShorthandPropertyAssignment:
          recordFunctionValue(node);
          break;
        case SyntaxKind.ClassDeclaration:
          recordClassParameters(node);
          recordHeritage(node);
          break;
        case SyntaxKind.InterfaceDeclaration:
          recordHeritage(node);
          break;
        case SyntaxKind.PropertyAccessExpression:
          if (propertyAccess) propertyReference(node);
          break;
        case SyntaxKind.MethodDeclaration:
          if (methodFacts) recordMethodFacts(node);
          break;
        case SyntaxKind.ReturnStatement:
          recordReturnRead(node);
          break;
        case SyntaxKind.ImportType:
          recordImportType(node);
          break;
        case SyntaxKind.ImportEqualsDeclaration: {
          // Only require("path") brings in a file. A qualified entity name
          // refers to an already visible namespace in the current scope.
          const ref = node.moduleReference;
          if (ref.kind === SyntaxKind.ExternalModuleReference && ref.expression)
            edge('IMPORTS', node.getSourceFile(), importedDeclaration(ref.expression));
          break;
        }
        case SyntaxKind.ImportDeclaration:
        case SyntaxKind.ExportDeclaration:
          if (node.moduleSpecifier)
            edge('IMPORTS', node.getSourceFile(), importedDeclaration(node.moduleSpecifier));
          break;
        case SyntaxKind.NewExpression:
        case SyntaxKind.CallExpression:
        case SyntaxKind.TaggedTemplateExpression:
        case SyntaxKind.JsxOpeningElement:
        case SyntaxKind.JsxSelfClosingElement:
          recordCall(node);
          break;
        case SyntaxKind.TypeReference:
          recordTypeReference(node);
          break;
      }
      node.forEachChild(visit);
    }

    for (const file of files) {
      const source = program.getSourceFile(file);
      assert.ok(source, 'Missing compiler source ' + file);
      onSourceFile?.(source, checker, project);
      visit(source);
    }
  } finally {
    api.close();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [directory, relation = 'CALLS'] = process.argv.slice(2);
  assert.ok(
    directory && relations.includes(relation),
    'Usage: node compiler-report.mjs <project> [' + relations.join('|') + ']',
  );
  const report = compilerReport(
    path.resolve(directory),
    [],
    relation === 'DECLARATIONS' || relation === 'HAS_METHOD',
    {
      methodFacts: relation === 'METHOD_FACTS',
      propertyAccess: relation === 'PROPERTY_READS' || relation === 'PROPERTY_WRITES',
    },
  );
  console.log(JSON.stringify({ producer: 'TypeScript', ...report[relation] }, null, 2));
}
