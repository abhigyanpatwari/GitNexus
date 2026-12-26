deliver <- function() {
  observe()
}

standard <- function() {
  observe()
  deliver()
  deliver()
}

express <- function() {
  observe()
  deliver <- function() {
    observe()
  }
  dispatch <- function() {
    observe()
    deliver()
  }
  deliver()
  dispatch()
}

archive <- function() {
  deliver <- function() {
    observe()
  }
}

exercise <- function() {
  standard()
  express()
  deliver()
}
