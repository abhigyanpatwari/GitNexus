package com.acme.billing

class Ledger {
    // Negative resolver control: roundUp is private to Rounding.kt.
    fun round(cents: Int): Int = roundUp(cents)

    fun samples(): Int = sampleAmounts().size

    // Negative resolver control: no Int receiver is available to toDollars.
    fun label(): String = toDollars()
}
