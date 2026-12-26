use crate::tools;
use tools::ToolCtx;

pub fn with_let_value(ctx: &ToolCtx, name: &str) -> usize {
    let dispatch = 5usize;
    dispatch + tools::dispatch(ctx, name)
}

pub fn with_for(ctx: &ToolCtx, name: &str) -> usize {
    let mut total = 0;
    for dispatch in 0..3usize {
        total += dispatch + tools::dispatch(ctx, name);
    }
    total
}

pub fn with_match(ctx: &ToolCtx, name: &str, o: Option<usize>) -> usize {
    match o {
        Some(dispatch) => dispatch + tools::dispatch(ctx, name),
        None => 0,
    }
}

pub fn with_if_let(ctx: &ToolCtx, name: &str, o: Option<usize>) -> usize {
    if let Some(dispatch) = o {
        dispatch + tools::dispatch(ctx, name)
    } else {
        0
    }
}
