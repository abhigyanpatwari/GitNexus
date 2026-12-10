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

derived = binding.Derived()
for call in (derived.inst_noself, binding.Derived.cls_plain, binding.Derived.explicit_cls_plain,
             derived.explicit_inst_noself):
    try:
        call()
    except TypeError:
        pass
    else:
        raise AssertionError(f"{call.__qualname__} ran")
assert derived.inst_plain() == derived.explicit_inst_plain() == "plain"
assert derived.inst_cm() == binding.Derived.cls_cm() == "cm"
assert derived.inst_sm() == binding.Derived.cls_sm() == "sm"
assert binding.Derived.cls_noself() == binding.Derived.explicit_cls_noself() == "noself"

arg_derived = binding.ArgDerived()
for call in (arg_derived.inst_plain_arg_missing, arg_derived.inst_plain_arg_extra,
             arg_derived.inst_static_arg_missing, binding.ArgDerived.cls_make_missing,
             binding.ArgDerived.cls_make_extra, binding.ArgDerived.cls_plain_arg,
             binding.ArgDerived.explicit_cls_make_missing):
    try:
        call()
    except TypeError:
        pass
    else:
        raise AssertionError(f"{call.__qualname__} ran")
assert arg_derived.inst_plain_arg() == arg_derived.inst_make() == arg_derived.inst_static_arg() == 1
assert binding.ArgDerived.cls_make() == binding.ArgDerived.explicit_cls_make() == 1
assert binding.ArgDerived.cls_static_arg() == 1
assert binding.ArgDerived.cls_plain_arg_explicit_self() == 1

assert type(binding.spelled_new()) is binding.Spelled
assert binding.spelled_init_subclass() is None
assert binding.spelled_class_getitem() == 1
assert binding.Spelled.__dict__["__new__"].__class__ is staticmethod
