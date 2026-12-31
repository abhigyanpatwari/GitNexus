import app

repos = [app.Repo()]
app.list_target(repos)
app.set_target(repos)
app.generator_target(repos)
app.call_target()
app.enumerate_target(repos)
app.items_target({"a": app.Repo()})
app.values_target({"a": app.Repo()})
app.nested_target(repos, [app.Other()])
app.shadowed_target(repos)
app.same_name_target(repos)
app.tuple_enumerate_target(repos)
app.tuple_items_target({"a": app.Repo()})
app.enumerate_start_target(repos, 1)
