from collections import OrderedDict

import app
from jobs import Job, Queue

app.remove_first_job()
app.drop_from_list()
app.drop_from_parameter([Job()])
app.clear_job(Job())
for clear in (
    app.clear_list,
    app.clear_typing_list,
    app.clear_qualified,
    app.clear_quoted,
    app.clear_optional,
    app.clear_nullable,
    app.clear_copy,
):
    clear([Job()])
for clear in (app.clear_set, app.clear_typing_set):
    clear({Job()})
for clear in (app.clear_dict, app.clear_typing_dict):
    clear({"a": Job()})
app.clear_ordered(OrderedDict(a=Job()))
app.clear_variable()
app.clear_result(Queue())
app.clear_function_result()
app.Board().clear_field()
app.count_job(Job())
app.count_tuple((Job(),))
app.count_sequence([Job()])
app.advance_job(Job())
app.advance_iterator(iter([Job()]))
