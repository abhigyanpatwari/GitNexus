from resources import Rebound, Decoy


def owner_Rebound():
    resource = Rebound()
    try:
        yield resource
    finally:
        resource.close()


def owner_Decoy():
    resource = Decoy()
    try:
        yield resource
    finally:
        resource.close()
