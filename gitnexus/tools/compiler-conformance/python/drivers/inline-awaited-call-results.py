import asyncio

import app
from models import Repo


async def main():
    await app.assigned()
    await app.assigned_method(Repo())
    await app.assigned_module_function()
    await app.walrus()
    await app.walrus_method(Repo())
    await app.nullable(True)
    await app.nullable_or()
    await app.looped()
    await app.rebound_parameter(Repo())
    await app.rebound_in_loop(Repo())
    await app.rebound_local()
    await app.mapping_keys()
    await app.reversed_mapping_keys()
    await app.whole_list(Repo())
    await app.indexed_list(Repo())
    await app.iterate_list(Repo())
    await app.awaited_class()
    await app.ordinary_class()
    await app.typed_await()
    await app.aliased_list()
    await app.aliased_job()
    await app.aliased_element()
    await app.assigned_mapping()
    await app.read_properties()
    await app.after_unknown_await()
    await app.iterate_tuple()
    await app.iterate_mixed_tuple()


asyncio.run(main())
