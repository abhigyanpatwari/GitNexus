from unittest import TestCase

raises = TestCase().assertRaises

import app
# Stepping the coroutine without an event loop reaches asyncio.to_thread and
# raises before the stdlib can create a worker.
with raises(RuntimeError):
    app.passes_function().send(None)
app.calls_directly()
app.uses_constant()
app.uses_local_constant()
app.passes_function_sync([1])
app.passes_local_function([1])
