from resources import Named, Alias, StarFirst, AfterCall, NotExported, ReexportAssign, ReexportImport, Redefined, ConditionalStar, ConditionalDef


def owner_Named():
    resource = Named()
    try:
        yield resource
    finally:
        resource.close()


def owner_Alias():
    resource = Alias()
    try:
        yield resource
    finally:
        resource.close()


def owner_StarFirst():
    resource = StarFirst()
    try:
        yield resource
    finally:
        resource.close()


def owner_AfterCall():
    resource = AfterCall()
    try:
        yield resource
    finally:
        resource.close()


def owner_NotExported():
    resource = NotExported()
    try:
        yield resource
    finally:
        resource.close()


def owner_ReexportAssign():
    resource = ReexportAssign()
    try:
        yield resource
    finally:
        resource.close()


def owner_ReexportImport():
    resource = ReexportImport()
    try:
        yield resource
    finally:
        resource.close()


def owner_Redefined():
    resource = Redefined()
    try:
        yield resource
    finally:
        resource.close()


def owner_ConditionalStar():
    resource = ConditionalStar()
    try:
        yield resource
    finally:
        resource.close()


def owner_ConditionalDef():
    resource = ConditionalDef()
    try:
        yield resource
    finally:
        resource.close()
