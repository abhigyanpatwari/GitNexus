use crate::tools::{self, ToolCtx};

// In shadowed.rs the bare patterns would match this constant instead of binding locals.
#[allow(non_upper_case_globals)]
const dispatch: usize = 1;

pub fn with_const(ctx: &ToolCtx, name: &str) -> usize {
    dispatch + tools::dispatch(ctx, name)
}
