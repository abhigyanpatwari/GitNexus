from unittest import TestCase

raises = TestCase().assertRaises

import class_body, counter, deleted, imported_global, installed, receiver, remote, typed
counter.bump()
counter.report()
remote.remote_reader()
with raises(NameError):
    installed.installed_reader()
installed.install()
installed.installed_reader()
imported_global.rebind()
imported_global.imported_global_reader()
receiver.persist()
receiver.persist_stable()
receiver.swap()
receiver.persist()
class_body.mode_reader()
with raises(NameError):
    deleted.flag_reader()
for refresh in (False, True):
    if refresh:
        typed.refresh()
    typed.use_declared()
    typed.use_alias()
    typed.use_walrus()
    typed.use_comp()
