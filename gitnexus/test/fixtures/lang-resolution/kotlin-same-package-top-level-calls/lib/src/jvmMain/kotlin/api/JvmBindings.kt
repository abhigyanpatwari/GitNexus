package api

import fallback.*

fun jvmPlatformLookup(): String = iosOnlyName()
fun jvmPlatformControl(): String = jvmOnlyName()
internal fun jvmOnlyName(): String = "JVM"
