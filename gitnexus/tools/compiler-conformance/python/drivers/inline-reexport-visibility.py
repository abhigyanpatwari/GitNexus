from unittest import TestCase

raises = TestCase().assertRaises

import consumer, inner
from pkg.private import setup
for call in (consumer.alias, consumer.hidden, consumer.chained, consumer.wildcard,
             consumer.local_member, consumer.compound, inner.inner_alias, inner.sibling,
             inner.local_only, inner.outer, setup):
    call()
for call in (consumer.wildcard_private, consumer.wildcard_restricted, consumer.wildcard_nested,
             consumer.not_exported, consumer.not_exported_class):
    with raises(AttributeError):
        call()
with raises(AttributeError):
    consumer.receiver_shadow(object())
with raises(NameError):
    inner.absent_sibling()
