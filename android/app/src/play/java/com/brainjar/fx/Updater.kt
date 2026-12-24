package com.brainjar.fx

import android.app.Activity

/** Google Play version: Play does the updating, so there is nothing here. */
class Updater(@Suppress("UNUSED_PARAMETER") act: Activity, @Suppress("UNUSED_PARAMETER") emit: (String) -> Unit) {
    fun state() = ""
    fun started() {}
    fun stopped() {}
    fun check() {}
    fun install() {}
    fun setAuto(@Suppress("UNUSED_PARAMETER") on: Boolean) {}
    fun setSafe(@Suppress("UNUSED_PARAMETER") safe: Boolean) {}
}
