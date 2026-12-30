options(warn = 2)
if (getRversion() < "4.3.0") stop("R conformance requires R 4.3 or newer", call. = FALSE)

script <- sub("^--file=", "", grep("^--file=", commandArgs(), value = TRUE))
stopifnot(length(script) == 1L)
file <- normalizePath(
  file.path(dirname(script), "..", "..", "..", "test", "fixtures",
            "compiler-conformance", "r-dispatch", "dispatch.R"),
  mustWork = TRUE
)

# Inspect the actual closure, including when a same-name definition in a
# surrounding environment shadows the top-level function.
observe <- function() {
  target <- sys.parent()
  caller <- sys.parent(2L)
  site <- sys.call(target)
  line <- function(x) {
    ref <- attr(x, "srcref")
    stopifnot(inherits(ref, "srcref"), identical(attr(ref, "srcfile")$filename, file))
    ref[[1L]]
  }
  cat(as.character(site[[1L]]), line(site), line(sys.function(caller)),
      line(sys.function(target)), sep = "\t")
  cat("\n")
}

source(file, keep.source = TRUE)
exercise()
