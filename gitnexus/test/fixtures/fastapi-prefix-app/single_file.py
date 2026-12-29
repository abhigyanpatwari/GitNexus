from fastapi import APIRouter, FastAPI

app = FastAPI()
router = APIRouter(prefix="/orders")


@router.get("/latest")
def latest_order():
    return {}


@app.get("/single-health")
def health():
    return {}


# The router lives in this file, so no import names it.
app.include_router(router, prefix="/shop")
