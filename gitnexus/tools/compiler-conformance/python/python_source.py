"""Join CPython instruction positions to complete explicit AST calls and declarations."""

import ast
import dis
import io
import tokenize
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Site:
    file: str
    start: str
    end: str
    owner: str

    def record(self):
        return {'file': self.file, 'start': self.start, 'end': self.end, 'owner': self.owner}


SEPARATE_EVALUATIONS = (ast.Call, ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)


def position(node):
    return (node.lineno, node.end_lineno, node.col_offset, node.end_col_offset)


def utf8_col_to_utf16(line_text, utf8_byte_col):
    prefix = line_text.encode('utf-8')[:utf8_byte_col].decode('utf-8')
    return len(prefix.encode('utf-16-le')) // 2


def decorator_spans(source):
    """Include the @ and any parentheses outside the AST expression."""
    start = end = None
    for token in tokenize.generate_tokens(io.StringIO(source).readline):
        if start is None:
            if token.string == '@' and not token.line[:token.start[1]].strip():
                start = token.start
        elif token.type == tokenize.NEWLINE:
            yield start, end
            start = end = None
        elif token.type not in {tokenize.COMMENT, tokenize.NL}:
            end = token.end


class SourceFile(ast.NodeVisitor):
    def __init__(self, path, relative):
        with tokenize.open(path) as source_file:
            source = source_file.read()
        self.source = source
        self.file = relative
        self.owner = relative
        self.lines = source.split('\n')
        self.declarations = []
        self.definitions = {}
        self.lambdas = {}
        self.sites = {}
        self.operands = []
        self.calls = {}
        self._calls_by_code = {}
        self.lookups = {}
        self.super_calls = {}
        self.context_expressions = set()
        self.decorator_bounds = list(decorator_spans(source))
        self.decorators = {}
        self.applications = []
        self.implicit = set()
        self.visit(ast.parse(source, filename=str(path)))

    def coordinate(self, line, column):
        return f'{line}:{utf8_col_to_utf16(self.lines[line - 1], column)}'

    def visit_declaration(self, node):
        name = node.name
        location = f'{self.file}#{self.coordinate(node.lineno, node.col_offset)}'
        self.declarations.append({'file': self.file, 'name': name, 'line': node.lineno, 'target': location})
        first = node.decorator_list[0].lineno if node.decorator_list else node.lineno
        self.definitions[first, name] = location
        self.definitions[node.lineno, name] = location
        # Defaults, annotations, bases, and decorators evaluate in the enclosing scope.
        self.implicit.add(position(node))
        for decorator in node.decorator_list:
            self.index_decorator(decorator)
        body = set(node.body)
        for child in ast.iter_child_nodes(node):
            if child not in body:
                self.visit(child)
        enclosing, self.owner = self.owner, location
        for statement in node.body:
            self.visit(statement)
        self.owner = enclosing

    visit_FunctionDef = visit_declaration
    visit_AsyncFunctionDef = visit_declaration
    visit_ClassDef = visit_declaration

    def index_decorator(self, decorator):
        line, _, col, _ = position(decorator)
        point = (line, len(self.lines[line - 1].encode('utf-8')[:col].decode('utf-8')))
        start, end = next(bounds for bounds in self.decorator_bounds if bounds[0] <= point < bounds[1])
        def coordinate(point):
            line, col = point
            return f"{line}:{len(self.lines[line - 1][:col].encode('utf-16-le')) // 2}"
        application = Site(self.file, coordinate(start), coordinate(end), self.owner)
        self.applications.append(application)
        self.decorators[position(decorator)] = (application, isinstance(decorator, ast.Call))

    def visit_Lambda(self, node):
        target = f'{self.file}#{self.coordinate(node.lineno, node.col_offset)}'
        self.declarations.append({'file': self.file, 'name': '<lambda>', 'line': node.lineno, 'target': target})
        self.lambdas.setdefault(node.lineno, []).append((position(node.body), target))
        self.visit(node.args)
        enclosing, self.owner = self.owner, target
        self.visit(node.body)
        self.owner = enclosing

    def lambda_target(self, code):
        spans = set(code.co_positions())
        matches = [target for body, target in self.lambdas.get(code.co_firstlineno, ()) if body in spans]
        if len(matches) != 1:
            raise ValueError(f'No unique lambda declaration for {self.file}:{code.co_firstlineno}')
        return matches[0]

    def visit_Call(self, node):
        pos = position(node)
        site = Site(self.file, self.coordinate(node.lineno, node.col_offset),
                    self.coordinate(node.end_lineno, node.end_col_offset), self.owner)
        self.sites[pos] = self.calls[pos] = site
        # A framework can turn a passed callable into a product dependency.
        # Keep its source operand distinct from an explicit runtime invocation.
        # A keyword value is an operand named by its keyword. `*args` and `**kwargs`
        # name no operand statically.
        operands = [(arg, None) for arg in node.args]
        operands += [(item.value, item.arg) for item in node.keywords if item.arg is not None]
        for arg, keyword in operands:
            if isinstance(arg, (ast.Name, ast.Attribute)):
                operand = {
                    'file': self.file, 'start': self.coordinate(arg.lineno, arg.col_offset),
                    'end': self.coordinate(arg.end_lineno, arg.end_col_offset),
                    'source': ast.get_source_segment(self.source, arg),
                }
                if keyword is not None:
                    operand['keyword'] = keyword
                self.operands.append(operand)
        func = node.func
        self._record_lookups(func, site)
        if isinstance(func, ast.Attribute):
            self._method_positions(func, node, site)
        self.generic_visit(node)

    def _record_lookups(self, callee, site):
        # A failed name, attribute or subscript lookup while forming the callee
        # occurs before CALL, including one inside a subscript index. Nested calls,
        # lambdas and comprehensions have independent sites or frames and never
        # prove the outer call ran.
        pending = [callee]
        while pending:
            node = pending.pop()
            if isinstance(node, SEPARATE_EVALUATIONS):
                continue
            if isinstance(node, (ast.Name, ast.Attribute, ast.Subscript)):
                self.lookups[position(node)] = site
            pending.extend(ast.iter_child_nodes(node))

    def _method_positions(self, func, node, site):
        if func.end_lineno != node.lineno:
            # CPython 3.13 positions this optimized CALL by subtracting the
            # normalized attribute's code-point count from its UTF-8 end column.
            # This is an instruction lookup key. The reported span comes from the full AST call.
            shifted = (func.end_lineno, node.end_lineno,
                       func.end_col_offset - len(func.attr), node.end_col_offset)
            self.calls[shifted] = site

    def visit_Attribute(self, func):
        receiver = func.value
        if isinstance(receiver, ast.Call) and isinstance(receiver.func, ast.Name) and receiver.func.id == 'super':
            self.super_calls[position(func)] = position(receiver)
        self.generic_visit(func)

    def visit_implicit(self, node):
        self.implicit.add(position(node))
        self.generic_visit(node)

    visit_GeneratorExp = visit_implicit
    def visit_With(self, node):
        # __exit__ CALL is positioned on the context expression itself.
        for item in node.items:
            self.context_expressions.add(position(item.context_expr))
            self.implicit.add(position(item.context_expr))
        self.visit_implicit(node)

    visit_AsyncWith = visit_With

    def decorator_or_call(self, pos, seen):
        if pos in self.decorators:
            application, factory_call = self.decorators[pos]
            # @factory() compiles two CALLs with the same expression position.
            # The first evaluates the factory, the second applies its result.
            if not factory_call or pos in seen:
                seen.discard(pos)
                return application
            seen.add(pos)
        return self.calls.get(pos)

    def calls_by_offset(self, code):
        cached = self._calls_by_code.get(code)
        if cached is not None:
            return cached
        mapped = {}
        seen_decorators = set()
        instructions = list(dis.get_instructions(code))
        for instruction, following in zip(instructions, instructions[1:]):
            pos = instruction.positions
            if instruction.opname == 'LOAD_SUPER_ATTR':
                pos = self.super_calls.get(pos)
            elif instruction.opname not in {'CALL', 'CALL_KW', 'CALL_FUNCTION_EX'}:
                continue
            if pos in self.context_expressions and following.opname not in {'BEFORE_WITH', 'BEFORE_ASYNC_WITH'}:
                # The cleanup CALL to __exit__ has the same source position
                # as the expression that originally evaluated the manager.
                mapped[instruction.offset] = None
                continue
            if pos in self.calls or pos in self.decorators:
                mapped[instruction.offset] = self.decorator_or_call(pos, seen_decorators)
            elif instruction.positions in self.implicit:
                mapped[instruction.offset] = None
        self._calls_by_code[code] = mapped
        return mapped


class FixtureIndex:
    def __init__(self, fixture_dir):
        self.fixture_dir = fixture_dir.resolve()
        self.files = {}
        for path in sorted(self.fixture_dir.rglob('*.py')):
            resolved = path.resolve()
            relative = resolved.relative_to(self.fixture_dir).as_posix()
            if str(resolved) in self.files:
                raise ValueError(f'Multiple fixture paths for {relative}')
            self.files[str(resolved)] = SourceFile(resolved, relative)

    def declaration(self, filename, first_line, name):
        source = self.files.get(filename)
        if source is None:
            return None
        target = source.definitions.get((first_line, name))
        if target is None:
            raise ValueError(f'No source declaration for {source.file}:{first_line} {name}')
        return target

    def function_declaration(self, code):
        source = self.files.get(code.co_filename)
        if source is not None and code.co_name == '<lambda>':
            return source.lambda_target(code)
        return self.declaration(code.co_filename, code.co_firstlineno, code.co_name)
