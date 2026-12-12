from typing import get_type_hints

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
for probe, parameter, local_class, expected in (
    (postponed.read_postponed, 'cfg', postponed.Config, False),
    (quoted.read_quoted, 'cfg', quoted.Config, False),
    (redefined.read_deferred, 'config', redefined.Config, True),
):
    receiver = get_type_hints(probe)[parameter]
    assert receiver is local_class, (probe.__qualname__, receiver)
    assert probe(receiver()) is expected
