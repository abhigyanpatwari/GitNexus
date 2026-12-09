import app, eager, postponed, quoted, rebound, redefined, service, settings, unicode
for call in (app.from_factory, app.from_fluent, app.from_later_class, app.from_free_function):
    call()
instance = service.UserService()
instance.merge(instance)
service.export(service.Report())
rebound.read_first(rebound.read_first.__annotations__['config']())
rebound.read_second(rebound.Config())
unicode.use_before(unicode.Étoile())
unicode.use_after(unicode.Étoile())
eager.Service().configure(settings.Config())
postponed.read_postponed(postponed.Config())
quoted.read_quoted(quoted.Config())
redefined.read_deferred(redefined.Config())
