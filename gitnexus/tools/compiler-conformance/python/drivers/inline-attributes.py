from pkg import model, use
p = model.Plain()
use.read_from_annotated_return()
use.read_from_constructor()
use.read_from_annotated_param(p)
use.read_from_loop_target(p)
use.increment(p)
use.increment_fallback(p)
