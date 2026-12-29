from flask import Flask

app = Flask(__name__)

ALLOWED = ["PUT"]
SEARCH = "/search"


@app.route("/pay", methods=["POST"])
def pay():
    return "ok"


@app.route("/form", methods=["GET", "POST"])
def form():
    return "ok"


@app.route("/plain")
def plain():
    return "ok"


@app.route("/dynamic", methods=ALLOWED)
def dynamic():
    return "ok"


@app.route(SEARCH, methods=["GET", "POST"])
def search():
    return "ok"


@app.post("/short")
def short():
    return "ok"
