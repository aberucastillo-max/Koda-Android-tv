package com.ivor.ivormusic.data

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Downloads an update's APK and hands it to the system installer, so an update
 * installs over the app in place: same package, same signing key, data kept.
 *
 * Built for the TV build, where there is often no browser to take a download
 * link. The system still asks the person to confirm the install, and the first
 * time it asks them to let Koda install apps.
 */
object ApkInstaller {

    sealed interface State {
        data object Idle : State
        data class Downloading(val fraction: Float?) : State
        data object NeedsPermission : State
        data object Installing : State
        data class Failed(val message: String) : State
    }

    private val _state = MutableStateFlow<State>(State.Idle)
    val state: StateFlow<State> = _state.asStateFlow()

    private val client = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .followRedirects(true)
        .build()

    /** Downloads [url] and opens the installer for it. Safe to call again after a failure. */
    suspend fun downloadAndInstall(context: Context, url: String) {
        val app = context.applicationContext
        if (_state.value is State.Downloading) return
        if (!canInstall(app)) {
            _state.value = State.NeedsPermission
            openInstallPermissionSettings(context)
            return
        }
        _state.value = State.Downloading(null)
        val apk = try {
            download(app, url)
        } catch (e: kotlinx.coroutines.CancellationException) {
            _state.value = State.Idle
            throw e
        } catch (e: Exception) {
            _state.value = State.Failed(e.message ?: "Download failed")
            return
        }
        _state.value = State.Installing
        if (!openInstaller(context, apk)) {
            _state.value = State.Failed("No installer could open the update")
        }
    }

    fun reset() {
        if (_state.value !is State.Downloading) _state.value = State.Idle
    }

    fun canInstall(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
            context.packageManager.canRequestPackageInstalls()

    /** The "Install unknown apps" switch for Koda, or the general security page where that is missing (some TVs). */
    fun openInstallPermissionSettings(context: Context) {
        val specific = Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:${context.packageName}")
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val general = Intent(Settings.ACTION_SECURITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        for (intent in listOf(specific, general)) {
            try {
                context.startActivity(intent)
                return
            } catch (_: ActivityNotFoundException) {
            } catch (_: SecurityException) {
            }
        }
    }

    private suspend fun download(context: Context, url: String): File = withContext(Dispatchers.IO) {
        val dir = File(context.cacheDir, "updates").apply { mkdirs() }
        dir.listFiles()?.forEach { it.delete() }
        val target = File(dir, "koda-update.apk")
        val partial = File(dir, "koda-update.apk.part")
        val request = Request.Builder().url(url).header("User-Agent", "Koda-Android").build()
        client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) error("GitHub answered ${response.code}")
            val body = response.body ?: error("Empty download")
            val total = body.contentLength().takeIf { it > 0 }
            body.byteStream().use { input ->
                partial.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    var copied = 0L
                    var lastReported = -1
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        output.write(buffer, 0, read)
                        copied += read
                        if (total != null) {
                            val percent = (copied * 100 / total).toInt()
                            if (percent != lastReported) {
                                lastReported = percent
                                _state.value = State.Downloading(copied.toFloat() / total)
                            }
                        }
                    }
                }
            }
        }
        if (!partial.renameTo(target)) error("Could not save the update")
        target
    }

    private fun openInstaller(context: Context, apk: File): Boolean {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apk)
        val intent = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        return try {
            context.startActivity(intent)
            true
        } catch (_: ActivityNotFoundException) {
            false
        }
    }
}
