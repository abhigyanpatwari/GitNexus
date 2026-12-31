from collections import OrderedDict

import app
from jobs import Job, Queue

for call in (
    app.list_index,
    app.list_loop,
    app.typing_list_loop,
    app.nullable_loop,
    app.quoted_loop,
    app.copied_loop,
    app.copied_item,
    app.enumerate_loop,
):
    call([Job()])
for call in (
    app.dict_index,
    app.items_loop,
    app.enumerated_items_loop,
    app.print_names,
    app.enumerate_names,
):
    call({"a": Job()})
app.set_loop({Job()})
app.iterator_loop(iter([Job()]))
app.variable_loop()
app.result_loop()
app.result_variable_loop()
app.nested_loop([[Job()]])
app.rebound_parameter(Queue(), [Job()])
app.values_loop(OrderedDict(a=Job()))
app.key_loop({Job(): "a"})
app.qualified_loop([Job()])
app.later_loop([app.Later()])
app.title_job(Queue().first())
app.method_result_loop(Queue())
app.Worker(Queue()).field_result_loop()
app.conditional_import_loop([Job()])
