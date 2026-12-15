package conformance

class Ticket {
    fun stamp() = 1
}

fun Ticket?.stamp() = 2

fun safeTicket(ticket: Ticket?) = ticket?.stamp()
fun nullableTicket(ticket: Ticket?) = ticket.stamp()
fun presentTicket(ticket: Ticket) = ticket.stamp()
