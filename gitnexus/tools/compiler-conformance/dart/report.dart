import 'dart:convert';
import 'dart:io';

import 'package:analyzer/dart/analysis/analysis_context_collection.dart';
import 'package:analyzer/dart/analysis/results.dart';
import 'package:analyzer/dart/ast/ast.dart';
import 'package:analyzer/dart/ast/visitor.dart';
import 'package:analyzer/dart/element/element.dart';

Future<void> main(List<String> args) async {
  final root = Directory(args[0]).uri;
  final names = Set<String>.from(jsonDecode(args[1]));
  final contexts = AnalysisContextCollection(includedPaths: [args[0]]);
  final report = Report(names);
  try {
    for (final file in args.skip(2)) {
      final path = root.resolve(file).toFilePath();
      final session = contexts.contextFor(path).currentSession;
      final result = await session.getResolvedUnit(path);
      if (result is! ResolvedUnitResult) {
        throw StateError('Failed to resolve $file: $result');
      }
      final visitor = Calls(report, file, result);
      result.unit.accept(visitor);
      for (final d in result.diagnostics) {
        report.diagnostics.add(
          '$file:${visitor.position(d.offset)} ${d.diagnosticCode.name}',
        );
      }
    }
    stdout.writeln(
      jsonEncode({
        'definitions': report.definitions,
        'calls': report.calls,
        'diagnostics': report.diagnostics,
      }),
    );
  } finally {
    await contexts.dispose();
  }
}

class Report {
  Report(this.names);
  final Set<String> names;
  final ids = <Element, int>{};
  final definitions = <List<Object>>[];
  final calls = <Map<String, Object?>>[];
  final diagnostics = <String>[];

  // An instantiated or inherited member refers to its source declaration.
  int id(Element element) =>
      ids.putIfAbsent(element.baseElement, () => ids.length);
}

class Calls extends RecursiveAstVisitor<void> {
  Calls(this.report, this.file, this.unit);
  final Report report;
  final String file;
  final ResolvedUnitResult unit;
  String? caller;

  String position(int offset) {
    final location = unit.lineInfo.getLocation(offset);
    return '${location.lineNumber}:${location.columnNumber - 1}';
  }

  void declaration(AstNode node, String name, ExecutableFragment? fragment) {
    final saved = caller;
    caller = '$file#${position(node.offset)}';
    if (report.names.contains(name)) {
      report.definitions.add([
        report.id(fragment!.element),
        {'name': name, 'at': caller},
      ]);
    }
    node.visitChildren(this);
    caller = saved;
  }

  @override
  void visitMethodDeclaration(MethodDeclaration node) =>
      declaration(node, node.name.lexeme, node.declaredFragment);

  @override
  void visitFunctionDeclaration(FunctionDeclaration node) =>
      declaration(node, node.name.lexeme, node.declaredFragment);

  // Analyzer recovery can resolve a method on the element of an invalid index.
  String? invalidIndex(Expression? receiver) {
    var target = receiver?.unParenthesized;
    while (target != null) {
      if (target is PostfixExpression && target.operator.lexeme == '!') {
        target = target.operand.unParenthesized;
        continue;
      }
      if (target is! IndexExpression) break;
      final error = indexDiagnostic(target);
      if (error != null) return error;
      target = target.realTarget.unParenthesized;
    }
    return null;
  }

  String? indexDiagnostic(IndexExpression receiver) {
    final index = receiver.index;
    for (final diagnostic in unit.diagnostics) {
      final code = diagnostic.diagnosticCode.name;
      final badKey =
          (code == 'ARGUMENT_TYPE_NOT_ASSIGNABLE' ||
              code == 'USE_OF_VOID_RESULT') &&
          diagnostic.offset == index.offset &&
          diagnostic.length == index.length;
      final uncheckedList =
          code == 'UNCHECKED_USE_OF_NULLABLE_VALUE' &&
          diagnostic.offset == receiver.leftBracket.offset;
      if (badKey || uncheckedList) {
        return '${position(diagnostic.offset)} $code';
      }
    }
    return null;
  }

  // An error in a nested expression does not by itself reject the outer call.
  // Match the analyzer's span for this argument, label or missing argument.
  String? invalidArgument(MethodInvocation call) {
    final list = call.argumentList;
    for (final diagnostic in unit.diagnostics) {
      final code = diagnostic.diagnosticCode.name;
      final offset = diagnostic.offset;
      final invalid = switch (code) {
        'NOT_ENOUGH_POSITIONAL_ARGUMENTS' =>
          offset == list.rightParenthesis.offset,
        'MISSING_REQUIRED_ARGUMENT' => offset == call.methodName.offset,
        'UNDEFINED_NAMED_PARAMETER' => list.arguments.any(
          (arg) => arg is NamedExpression && arg.name.offset == offset,
        ),
        'ARGUMENT_TYPE_NOT_ASSIGNABLE' ||
        'USE_OF_VOID_RESULT' ||
        'EXTRA_POSITIONAL_ARGUMENTS' => list.arguments.any((arg) {
          final value = arg is NamedExpression ? arg.expression : arg;
          return value.offset == offset && value.length == diagnostic.length;
        }),
        _ => false,
      };
      if (invalid) return '${position(offset)} $code';
    }
    return null;
  }

  @override
  void visitMethodInvocation(MethodInvocation node) {
    final method = node.methodName;
    if (report.names.contains(method.name)) {
      final indexError = invalidIndex(node.realTarget);
      final argumentError = invalidArgument(node);
      final target = indexError == null && argumentError == null
          ? method.element
          : null;
      report.calls.add({
        'file': file,
        'name': method.name,
        'start': position(method.offset),
        'end': position(method.end),
        'from': caller,
        if (indexError != null) 'indexError': indexError,
        if (argumentError != null) 'argumentError': argumentError,
        'id': target == null ? null : report.id(target),
      });
    }
    super.visitMethodInvocation(node);
  }
}
