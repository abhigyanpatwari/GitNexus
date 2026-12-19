package api

import fallback.*

fun iosPlatformLookup(): String = jvmOnlyName()
internal fun iosOnlyName(): String = "iOS"
