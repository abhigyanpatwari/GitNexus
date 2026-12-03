from resources import Forwarded


def owner_Forwarded():
    resource = Forwarded()
    try:
        yield resource
    finally:
        resource.close()
