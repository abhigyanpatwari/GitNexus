# CPython oracle for this fixture (python3.13 run.py). Of the two star imports
# that bind setattr, the later one wins: helpers_patch's def runs instead of
# builtins.setattr. It replaces Other.close rather than the apparent receiver's,
# so Apparent's declared cleanup still runs and Other's does not.
import patches

patches.apparent_generator.close()
patches.other_generator.close()
assert patches.apparent.closed is True
assert not hasattr(patches.other, "closed")
print("ok")
