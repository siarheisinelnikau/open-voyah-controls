package org.openvoyah.controls.data.updates

import android.content.Context
import org.openvoyah.controls.BuildConfig
import org.openvoyah.controls.platform.updates.SharedUpdateInstallJournal
import java.io.File

/** Shared finite catalog check for the home notice and the deliberately opened Updates screen. */
object AppUpdates {
    private var shared: OfficialUpdateRepository? = null

    @JvmStatic
    fun startup(context: Context) {
        repository(context).startup(UpdatePreferences(context).checkOnStartup())
    }

    @Synchronized
    internal fun repository(context: Context): OfficialUpdateRepository {
        shared?.let { return it }
        val app = context.applicationContext
        return OfficialUpdateRepository(BuildConfig.VERSION_NAME,
            File(app.cacheDir, "official-updates"),
            retainedSourcePath = { SharedUpdateInstallJournal(app).read()?.target?.sourcePath }).also {
            shared = it
        }
    }

    @JvmStatic
    fun availableVersion(context: Context): String? = repository(context).checks.value.latest?.version?.toString()
}
