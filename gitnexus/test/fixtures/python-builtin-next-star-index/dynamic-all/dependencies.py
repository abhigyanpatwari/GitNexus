from resources import Subject, Bystander


def owner_Subject():
    resource = Subject()
    try:
        yield resource
    finally:
        resource.close()


def owner_Bystander():
    resource = Bystander()
    try:
        yield resource
    finally:
        resource.close()
