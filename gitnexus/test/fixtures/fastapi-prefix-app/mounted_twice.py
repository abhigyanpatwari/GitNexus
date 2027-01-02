from fastapi import APIRouter, FastAPI

app = FastAPI()
router = APIRouter(prefix="/reports")


@router.get("/daily")
def daily_report():
    return {}


# app.include_router(router, prefix="/retired")
app.include_router(router)
app.include_router(router, prefix="/v2")
