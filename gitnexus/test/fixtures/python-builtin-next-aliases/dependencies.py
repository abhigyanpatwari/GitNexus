from resources import Aliased, Namespaced, Copied, Walrus, Untouched


def owner_Aliased():
    resource = Aliased()
    try:
        yield resource
    finally:
        resource.close()


def owner_Namespaced():
    resource = Namespaced()
    try:
        yield resource
    finally:
        resource.close()


def owner_Copied():
    resource = Copied()
    try:
        yield resource
    finally:
        resource.close()


def owner_Walrus():
    resource = Walrus()
    try:
        yield resource
    finally:
        resource.close()


def owner_Untouched():
    resource = Untouched()
    try:
        yield resource
    finally:
        resource.close()
