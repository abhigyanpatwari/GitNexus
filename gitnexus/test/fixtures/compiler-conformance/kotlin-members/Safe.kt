package conformance

class Ticket {
    fun stamp() = 1
}

fun Ticket?.stamp() = 2

fun safeTicket(ticket: Ticket?) = ticket?.stamp()
fun nullableTicket(ticket: Ticket?) = ticket.stamp()
fun presentTicket(ticket: Ticket) = ticket.stamp()

fun checkedTicket(ticket: Ticket?) {
    if (ticket != null) ticket.stamp()
}

fun guardedTicket(ticket: Ticket?) {
    if (ticket == null) return
    ticket.stamp()
}

fun clearedTicket(ticket: Ticket?) {
    var current: Ticket? = ticket
    if (current != null) {
        current.stamp()
        current = null
        current.stamp()
    }
}
