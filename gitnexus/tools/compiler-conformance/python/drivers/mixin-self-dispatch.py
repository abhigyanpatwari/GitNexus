from unittest import TestCase

raises = TestCase().assertRaises

from drivers.project_statements import load_after_error
from ambiguous_a import FirstWorker
from ambiguous_b import SecondWorker
from conditional import ConditionalWorker
from inherited import InheritedWorker
from mixins import AnnotatedCaller, LifecycleReceiverMixin
from wrong_arity import VariadicWrongArityWorker, WrongArityWorker

# LifecycleReceiverWorker's implicit __init_subclass__ calls an unbound instance
# method. Its intentional definition failure must also leave later cases testable.
worker = load_after_error('worker', 'LifecycleReceiverWorker', TypeError)
for instance in (worker.Worker(), InheritedWorker(), ConditionalWorker()):
    instance.first()
    instance.second()
    instance.renamed()
    AnnotatedCaller().call_annotated(instance)
for instance in (WrongArityWorker(), VariadicWrongArityWorker()):
    for dispatch in (instance.first, instance.second, instance.renamed):
        with raises(TypeError):
            dispatch()
for instance in (FirstWorker(), SecondWorker()):
    instance.dispatch()
with raises(AttributeError):
    worker.Worker().missing()
with raises(AttributeError):
    worker.VariadicPseudoReceiverWorker().variadic_dispatch()
with raises(TypeError):
    worker.NestedClassReceiverWorker.invoke_nested()
worker.ClassReceiverWorker.invoke(1)
worker.OrderedWorker().dispatch_order()
with raises(TypeError):
    worker.ShadowWorker().dispatch_shadow()
with raises(AttributeError):
    LifecycleReceiverMixin()
with raises(TypeError):
    worker.GenericWorker[int]
shape = worker.ArgumentShapeWorker()
for dispatch in (shape.positional_to_keyword_only, shape.keyword_to_positional_only,
                 shape.positional_missing_required_keyword):
    with raises(TypeError):
        dispatch()
worker.ArgumentForwardingWorker().forward_first(1)
worker.ArgumentForwardingWorker().forward_second(2)
with raises(AttributeError):
    worker.PrivateNameWorker().dispatch_private()
worker.ConcreteAbstractWorker().dispatch_abstract()
with raises(TypeError):
    worker.DuplicateDefinitionWorker().dispatch_duplicate()
