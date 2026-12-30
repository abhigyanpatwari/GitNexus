# CPython oracle for this fixture (python3.13 run.py): the star-imported
# install is a def, but it forwards to builtins.setattr, so the replacement
# still lands and the generator's declared cleanup does not run.
import patches

patches.generator.close()
assert not hasattr(patches.resource, "closed")
print("ok")
