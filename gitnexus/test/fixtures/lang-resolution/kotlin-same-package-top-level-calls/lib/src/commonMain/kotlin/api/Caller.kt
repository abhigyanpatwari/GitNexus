package api
import fallback.*
import foreign.*

fun productionLookup() = testShadow()
fun foreignLookup() = moduleScoped()
fun localLookup() = localInternal()
fun publicLookup() = publicSibling()
fun genericLookup() = identityOf(1)
fun dottedLookup() = dottedName()

fun ownWildcardLookup() = wildcardInternal()
fun privateWildcardLookup() = wildcardPrivate()
fun foreignWildcardLookup() = foreignInternal()
