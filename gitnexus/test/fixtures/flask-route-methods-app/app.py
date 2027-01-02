from builtins import setattr as install

from flask import Blueprint, Flask

app = Flask(__name__)
gateway = Flask("gateway")
admin = Blueprint("admin", __name__)

ALLOWED = ["PUT"]
OPTIONS = {"methods": ALLOWED}
SEARCH = "/" + ("\x73e" "arch")


class Docs:
    """Documentation metadata."""

    category = {"name": "documentation"}

    def route(self, *, rule, methods):
        return lambda fn: fn

    def bind(self, application):
        self.application = application
        if application is not None:
            self.route = application.route

    def title(self):
        return "Documentation"


DocsFactory = Docs
docs = DocsFactory()
alias = docs


if True:
    @alias.route(rule="/pay", methods=["DELETE"])
    @app.route(*(), rule="/\x70ay", methods=["POST", "PUT"])
    def pay():
        return "ok"


vars(docs).update(route=app.route)


@docs.route("/form", methods=["GET", "POST"])
def form():
    return "ok"


del docs.route
attached = Docs()
bound = Docs.bind(attached, app)


@docs.route(rule="/api/pay", methods=["DELETE"])
@attached.route(ｒule="/api" + ("/pay"), ｍethods=["POST", "PUT"])
def attached_pay():
    return "ok"


pending = Docs()


def enable():
    target = pending
    target.route = app.route


@pending.route(rule="/metadata", methods=["DELETE"])
def metadata():
    return "metadata"


enable()


@pending.route("/live", methods=["POST"])
def live():
    return "ok"


@app.route(**({"rule": "/bulk"} | {"methods": ["POST", "PUT"]}))
@admin.route(**{"rule": "/nested", **{"methods": ("POST", "PATCH")}})
def bulk():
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


@app.post("/sh\x6frt")
def short():
    return "ok"


@admin.route(
    # One endpoint accepts both PUT and DELETE.
    (SEARCH + "/\x64etails"),
    methods=(("PUT", "delete", "PUT")),
)
def details():
    return "ok"


@admin.route(methods={"HEAD", "OPTIONS"} | {"TRACE", "CONNECT"}, rule="/status")
def status():
    return "ok"


@app.route("/mixed", methods=[*("POST", "PATCH"), *ALLOWED, "post", "PROPFIND", "*"])
def mixed():
    return "ok"


@admin.route(rule=SEARCH, methods={"PATCH"})
def update_search():
    return "ok"


@app.route("/default", methods=(None))
def default_view():
    return "ok"


@gateway.route(rule="/options", **{"methods": ["GET", "post", "POST"]})
def options_view():
    return "ok"


@admin.route(SEARCH + "/empty", **{})
def empty_options():
    return "ok"


@app.route("/opaque", **OPTIONS)
def opaque():
    return "ok"


class App(object):
    def __init__(self):
        self.category = "documentation"

    def route(self, rule, methods):
        return lambda fn: fn


notes = App()

# Rebinding App changes new instances only.
from flask import Flask as App

store = App("store")


@notes.route("/keys", methods=["DELETE"])
@notes.route(rule="/keys", methods=["PATCH"])
@store.route(rule="/keys", methods={"GET": 1, "post": 2})
@store.route("/expanded", methods=[*{"PUT": 1, "DELETE": 2}, "put"])
def by_key():
    return "ok"


notes: object
install(notes, "route", app.route)


@notes.route("/replaced", methods=["POST", "PATCH"])
def replaced():
    return "ok"


class Routes:
    def route(self, rule, **options):
        return app.route(rule, **options)


class Labels(Docs):
    pass


routes = Routes()
labels = Labels()


@routes.route("/forward")
def forwarded():
    return "ok"


@routes.route(rule=SEARCH + "/forward", methods=["POST", "PUT"])
def forwarded_writes():
    return "ok"


@labels.route(rule="/joined", methods=["DELETE"])
@app.route("/joined", **({"strict_slashes": False} | {"methods": ["POST", "PATCH"]}))
@admin.route("/override", **({"methods": ["POST"]} | {"methods": ["PATCH"]}))
def joined():
    return "ok"


def attach(target: Docs):
    target.route = app.route


def register_views():
    pending = Docs()
    enable()  # Changes the module receiver, leaving this local one alone.
    metadata = Docs()
    api = Labels()
    api.bind(admin)
    public = Docs()
    attach(public)

    @pending.route(rule="/factory", methods=["DELETE"])
    @metadata.route(rule="/factory", methods=["PATCH"])
    @api.route("/factory", methods=["GET"] \
               + ["POST"])
    @public.route("/public", methods=("POST", "PUT"))
    def factory_view():
        return "ok"


register_views()


def attach_pair(first, second):
    first.route = app.route
    recipient = second
    recipient.route = app.route


class Metadata(Routes):
    def route(self, rule, **options):
        def decorate(fn) -> object:
            return fn
        return decorate


one = Docs()
two = Docs()
info = Metadata()
attach_pair(one, two)


class StaticDocs:
    @staticmethod
    def route(*, rule, methods):
        return lambda fn: fn


tags = StaticDocs()
class_tags = StaticDocs
assigned = Docs()
bind = assigned.bind
bind(app)
queued = Docs()


def attach_default(target=queued):
    target.route = app.route


attach_default()


@one.route("/first", methods=["PUT"])
@info.route(rule="/save", methods=["DELETE"])
@tags.route(rule="/save", methods=["PATCH"])
@class_tags.route(rule="/save", methods=["TRACE"])
@assigned.route("/bound", methods=["GET", "POST"])
@queued.route("/queued", methods=["GET", "POST"])
@two.route("/save", methods=["GET", "POST"])
def save():
    return "ok"


@app.ｒoute("/submit", methods=["POST", "PUT"])
def submit():
    return "ok"


class Wiring:
    @staticmethod
    def install(target):
        target.route, target.application = app.route, app


wired = Docs()
Wiring.install(wired)


@wired.route(*("/wired",), methods=["GET", "POST"])
def wired_form():
    return "ok"


def apply_route(*extras, target):
    target.route = app.route


def register_route(target):
    return setattr(target, "route", app.route)


selected_docs = Docs()
decoy_docs = Docs()
returned_docs = Docs()
apply_route(0, decoy_docs, target=selected_docs)
register_route(returned_docs)


@decoy_docs.route(rule="/selected", methods=["DELETE"])
@selected_docs.route("/selected", methods=["GET", "POST"])
@returned_docs.route("/returned", methods=["POST", "PATCH"])
@admin.route(*(), *[], *(SEARCH + "/submit",), methods=["POST", "PUT"])
def binding_cases():
    return "ok"


app.register_blueprint(admin)
