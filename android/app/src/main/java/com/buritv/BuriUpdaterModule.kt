package com.buritv

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.Settings
import androidx.core.content.ContextCompat
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.uimanager.ViewManager
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/**
 * Actualiza la app con el APK de una release de GitHub, sin salir de ella:
 * lo descarga (avisando el progreso a JS) y lo instala con PackageInstaller.
 * No reemplaza a hot-updater (eso actualiza el bundle JS): esto es para
 * cuando cambia código nativo, ya que la app no está en Play Store.
 *
 * Android exige que el usuario permita una vez a BuriTV instalar apps. Con
 * eso, de Android 12 en adelante instala sin preguntar nada más; antes, el
 * sistema muestra su confirmación encima de la app.
 */
class BuriUpdaterModule(private val ctx: ReactApplicationContext) :
    ReactContextBaseJavaModule(ctx) {

    override fun getName() = "BuriUpdater"

    /** Versión nativa instalada (versionName de build.gradle), para comparar contra el tag de la release. */
    @ReactMethod
    fun getAppVersion(promise: Promise) {
        try {
            promise.resolve(installedVersion())
        } catch (e: Exception) {
            promise.reject("E_VERSION", e)
        }
    }

    @ReactMethod
    fun canInstall(promise: Promise) {
        promise.resolve(ctx.packageManager.canRequestPackageInstalls())
    }

    /** Abre el permiso "instalar apps desconocidas" de BuriTV. */
    @ReactMethod
    fun openInstallPermission(promise: Promise) {
        val own = Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:${ctx.packageName}"),
        )
        // Algunos TV Box no traen esa pantalla: queda la de ajustes
        for (intent in listOf(own, Intent(Settings.ACTION_SETTINGS))) {
            try {
                ctx.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                promise.resolve(true)
                return
            } catch (e: Exception) {
                // probar la siguiente
            }
        }
        promise.reject("E_SETTINGS", "No se pudieron abrir los ajustes")
    }

    /** Descarga el APK. Si ya estaba completo (se canceló la instalación), no lo repite. */
    @ReactMethod
    fun download(url: String, size: Double, promise: Promise) {
        thread {
            try {
                val total = size.toLong()
                val target = apkFile(ctx)
                if (!target.exists() || target.length() != total || archiveVersion(target) == null) {
                    clean(ctx)
                    target.parentFile?.mkdirs()
                    // El APK, su copia en la sesión de instalación y la app ya instalada
                    if (target.parentFile!!.usableSpace < total * 3) {
                        promise.reject("E_SPACE", "No hay espacio suficiente")
                        return@thread
                    }
                    fetch(url, target, total)
                }
                val version = archiveVersion(target)
                if (version == null) {
                    target.delete()
                    promise.reject("E_DOWNLOAD", "El archivo llegó dañado")
                } else if (version == installedVersion()) {
                    // Release mal armada (tag nuevo con el APK de siempre):
                    // sin esto pediría actualizar para siempre
                    target.delete()
                    promise.reject("E_SAME_VERSION", "El APK es la versión ya instalada")
                } else {
                    promise.resolve(true)
                }
            } catch (e: Exception) {
                promise.reject("E_DOWNLOAD", e)
            }
        }
    }

    private fun fetch(url: String, target: File, total: Long) {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.connectTimeout = 20000
        conn.readTimeout = 30000
        try {
            if (conn.responseCode != 200) throw Exception("HTTP ${conn.responseCode}")
            var received = 0L
            var lastEmit = 0L
            conn.inputStream.use { input ->
                target.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buffer)
                        if (n < 0) break
                        output.write(buffer, 0, n)
                        received += n
                        val now = System.currentTimeMillis()
                        if (now - lastEmit > 250) {
                            lastEmit = now
                            emitProgress(received, total)
                        }
                    }
                }
            }
            if (received != total) throw Exception("Descarga incompleta")
            emitProgress(received, total)
        } finally {
            conn.disconnect()
        }
    }

    private fun emitProgress(received: Long, total: Long) {
        if (!ctx.hasActiveReactInstance()) return
        val data = Arguments.createMap().apply {
            putDouble("received", received.toDouble())
            putDouble("total", total.toDouble())
        }
        ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("BuriUpdaterProgress", data)
    }

    /**
     * Instala el APK descargado. Si sale bien, Android cierra la app y sigue
     * UpdatedReceiver; la promesa solo llega a responder cuando falla.
     */
    @ReactMethod
    fun install(promise: Promise) {
        thread {
            try {
                val apk = apkFile(ctx)
                val installer = ctx.packageManager.packageInstaller
                // Restos de intentos anteriores: ocupan lo mismo que el APK
                installer.mySessions.forEach {
                    try {
                        installer.abandonSession(it.sessionId)
                    } catch (e: Exception) {
                        // ya cerrada
                    }
                }

                val params = PackageInstaller.SessionParams(
                    PackageInstaller.SessionParams.MODE_FULL_INSTALL,
                )
                params.setAppPackageName(ctx.packageName)
                params.setSize(apk.length())
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    params.setRequireUserAction(
                        PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED,
                    )
                }

                val id = installer.createSession(params)
                installer.openSession(id).use { session ->
                    session.openWrite("buritv", 0, apk.length()).use { out ->
                        apk.inputStream().use { it.copyTo(out, 64 * 1024) }
                        session.fsync(out)
                    }
                    session.commit(resultSender(id, promise))
                }
            } catch (e: Exception) {
                promise.reject("E_INSTALL", e)
            }
        }
    }

    private fun resultSender(sessionId: Int, promise: Promise): android.content.IntentSender {
        val action = "${ctx.packageName}.INSTALL_RESULT.$sessionId"
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                val status = intent.getIntExtra(
                    PackageInstaller.EXTRA_STATUS,
                    PackageInstaller.STATUS_FAILURE,
                )
                if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                    // El sistema pide confirmar: su ventana se abre sobre la app
                    @Suppress("DEPRECATION")
                    val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
                    try {
                        val activity = ctx.currentActivity
                        if (activity != null) activity.startActivity(confirm)
                        else ctx.startActivity(confirm!!.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    } catch (e: Exception) {
                        ctx.unregisterReceiver(this)
                        promise.reject("E_INSTALL", e)
                    }
                    return
                }
                ctx.unregisterReceiver(this)
                if (status == PackageInstaller.STATUS_SUCCESS) {
                    promise.resolve(true)
                    return
                }
                val code = when (status) {
                    PackageInstaller.STATUS_FAILURE_ABORTED -> "E_CANCELLED"
                    PackageInstaller.STATUS_FAILURE_STORAGE -> "E_SPACE"
                    else -> "E_INSTALL"
                }
                promise.reject(code, intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE))
            }
        }
        ContextCompat.registerReceiver(
            ctx,
            receiver,
            IntentFilter(action),
            ContextCompat.RECEIVER_NOT_EXPORTED,
        )
        // MUTABLE: el sistema le agrega el resultado al intent
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or
            (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0)
        return PendingIntent.getBroadcast(
            ctx,
            sessionId,
            Intent(action).setPackage(ctx.packageName),
            flags,
        ).intentSender
    }

    /** Borra el APK descargado (ya instalado, o de una versión que ya no hace falta). */
    @ReactMethod
    fun cleanUp() {
        thread { clean(ctx) }
    }

    private fun installedVersion() =
        ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName

    private fun archiveVersion(apk: File): String? =
        ctx.packageManager.getPackageArchiveInfo(apk.path, 0)
            ?.takeIf { it.packageName == ctx.packageName }
            ?.versionName

    companion object {
        fun apkFile(context: Context) = File(File(context.cacheDir, "update"), "buritv.apk")

        fun clean(context: Context) {
            apkFile(context).parentFile?.deleteRecursively()
            // Donde lo dejaban las versiones 1.0.x, que no lo borraban
            context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
                ?.listFiles { f -> f.name.endsWith(".apk") }
                ?.forEach { it.delete() }
        }
    }
}

/**
 * Recién actualizada: borra el APK y vuelve a abrir la app. Android 10+ suele
 * impedir lo segundo (UpdateScreen avisa que hay que abrirla).
 */
class UpdatedReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        BuriUpdaterModule.clean(context)
        context.startActivity(
            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }
}

class BuriUpdaterPackage : ReactPackage {
    override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
        listOf(BuriUpdaterModule(reactContext))

    override fun createViewManagers(
        reactContext: ReactApplicationContext,
    ): List<ViewManager<*, *>> = emptyList()
}
