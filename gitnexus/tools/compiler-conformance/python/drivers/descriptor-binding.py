import binding

for call in (binding.instance_empty, binding.classmethod_instance, binding.classmethod_class,
             binding.keyword_instance, binding.assigned_instance, binding.Child().via_instance,
             binding.Child().via_classmethod):
    try:
        call()
    except TypeError as error:
        assert "takes 0 positional arguments but 1 was given" in str(error)
    else:
        raise AssertionError(f"{call.__qualname__} accepted an injected positional argument")

assert binding.class_empty() == binding.Child.via_class() == "plain"
assert binding.static_instance() == binding.static_class() == binding.Child().via_static() == "static"
assert binding.keyword_class() == 1
assert binding.assigned_class() == "assigned"
(instance,) = binding.variadic_instance()
assert type(instance) is binding.C
assert type(binding.defaulted_instance()) is binding.C
