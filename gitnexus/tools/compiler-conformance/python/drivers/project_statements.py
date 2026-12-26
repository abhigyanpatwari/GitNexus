"""Evaluate independent top-level fixture statements after a deliberate class-definition error."""

import ast
import sys
import tokenize
from pathlib import Path
from types import ModuleType


def load_after_error(module_name, failing_class, error_type):
    path = Path(sys.path[0], module_name + '.py')
    with tokenize.open(path) as source:
        tree = ast.parse(source.read(), filename=str(path))
    module = ModuleType(module_name)
    module.__file__ = str(path)
    sys.modules[module_name] = module
    found = False
    for node in tree.body:
        unit = compile(ast.Module(body=[node], type_ignores=[]), str(path), 'exec')
        if isinstance(node, ast.ClassDef) and node.name == failing_class:
            try:
                exec(unit, module.__dict__)
            except error_type:
                found = True
            else:
                raise AssertionError(f'{failing_class} must raise {error_type.__name__}')
        else:
            exec(unit, module.__dict__)
    assert found, failing_class
    return module
