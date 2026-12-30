from resources import Apparent, Other


def owner_Apparent():
    resource = Apparent()
    try:
        yield resource
    finally:
        resource.close()


def owner_Other():
    resource = Other()
    try:
        yield resource
    finally:
        resource.close()
