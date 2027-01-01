from fastapi import APIRouter

router = APIRouter(prefix="/local")


@router.get("")
def list_local():
    return []


@router.api_route("/multi", methods=["get", "POST", "GET"])
def multi():
    return []


@router.api_route("/default")
def default_route():
    return []


@router.api_route("/write", methods=("PATCH",))
def write():
    return []


VERBS = ["DELETE"]


@router.api_route("/dynamic", methods=VERBS)
def dynamic():
    return []


@router.api_route("/unpacked", **{"methods": ["POST"]})
def unpacked():
    return []


@router.api_route("/formatted", methods=[r"POST", '''PUT'''])
def formatted():
    return []


@router.api_route(path="/keyword", methods=["PATCH"])
def keyword_path():
    return []
