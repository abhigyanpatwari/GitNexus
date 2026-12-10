"""Lifetime and reuse of a fixture source's CPython instruction maps."""

import gc
import unittest
import weakref
from pathlib import Path
from tempfile import TemporaryDirectory

from python_source import SourceFile


class SourceFileTests(unittest.TestCase):
    def test_instruction_maps_are_reused_and_release_their_source(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / 'sample.py'
            program = 'len(())\n'
            path.write_text(program, encoding='utf-8')
            source = SourceFile(path, path.name)
            code = compile(program, str(path), 'exec')
            calls = source.calls_by_offset(code)
            self.assertTrue(calls)
            self.assertIs(source.calls_by_offset(code), calls)

            empty = compile('pass', str(path), 'exec')
            no_calls = source.calls_by_offset(empty)
            self.assertEqual(no_calls, {})
            self.assertIs(source.calls_by_offset(empty), no_calls)

            ref = weakref.ref(source)
            del source
            gc.collect()
            self.assertIsNone(ref())


if __name__ == '__main__':
    unittest.main()
