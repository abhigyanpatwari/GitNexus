package fallback

fun iosOnlyName(): String = "shared"
fun jvmOnlyName(): String = "shared"

fun testShadow() = "production"
fun moduleScoped() = "public fallback"
fun dottedName() = "free function"

fun localInternal() = "wildcard fallback"
internal fun wildcardInternal() = "same project"
private fun wildcardPrivate() = "private"
object Marker
