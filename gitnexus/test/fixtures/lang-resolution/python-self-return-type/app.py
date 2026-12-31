from builder import Builder, not_a_method


def use_instance():
    b = Builder()
    named = b.with_name("x")
    named.build()


def use_qualified():
    b = Builder()
    tagged = b.with_tag("t")
    tagged.build()


def use_quoted():
    b = Builder()
    noted = b.with_note("n")
    noted.build()


def use_classmethod():
    made = Builder.create()
    made.build()


def use_chain():
    Builder().with_name("x").build()


def use_outside_class():
    value = not_a_method()
    value.build()
