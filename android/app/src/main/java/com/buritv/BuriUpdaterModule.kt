package com.buritv

import android.app.DownloadManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Build
import android.os.Environment
import androidx.core.content.FileProvider
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.uimanager.ViewManager
import java.io.File

/**
 * Descarga el APK de una release de GitHub y abre el instalador del sistema.
 * No reemplaza a hot-updater (eso actualiza el bundle JS): esto es para
 * cuando cambia código nativo y toca repartir un APK nuevo, ya que la app no
 * está en Play Store (requiere permiso REQUEST_INSTALL_PACKAGES, declarado
 * en el manifest; el sistema pide habilitar "orígenes desconocidos" solo).
 */
class BuriUpdaterModule(private val ctx: ReactApplicationContext) :
    ReactContextBaseJavaModule(ctx) {

    override fun getName() = "BuriUpdater"

    /** Versión nativa instalada (versionName de build.gradle), para comparar contra el tag de la release. */
    @ReactMethod
    fun getAppVersion(promise: Promise) {
        try {
            val info = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
            promise.resolve(info.versionName)
        } catch (e: Exception) {
            promise.reject("E_VERSION", e)
        }
    }

    @ReactMethod
    fun downloadAndInstall(url: String, fileName: String, promise: Promise) {
        try {
            val dm = ctx.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager

            // Carpeta propia de la app: no requiere permiso de almacenamiento.
            // Debe coincidir con res/xml/file_paths.xml.
            val target = File(ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), fileName)
            if (target.exists()) target.delete()

            val request = DownloadManager.Request(Uri.parse(url))
                .setTitle("BuriTV")
                .setDescription("Descargando actualización…")
                .setDestinationInExternalFilesDir(ctx, Environment.DIRECTORY_DOWNLOADS, fileName)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setAllowedOverMetered(true)
                .setAllowedOverRoaming(true)

            val downloadId = dm.enqueue(request)

            val receiver = object : BroadcastReceiver() {
                override fun onReceive(receiverCtx: Context, intent: Intent) {
                    val id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1)
                    if (id != downloadId) return
                    try {
                        ctx.unregisterReceiver(this)
                    } catch (e: Exception) {
                        // ya desregistrado
                    }

                    val query = DownloadManager.Query().setFilterById(downloadId)
                    val cursor = dm.query(query)
                    var ok = false
                    if (cursor.moveToFirst()) {
                        val statusIdx = cursor.getColumnIndex(DownloadManager.COLUMN_STATUS)
                        ok = statusIdx >= 0 && cursor.getInt(statusIdx) == DownloadManager.STATUS_SUCCESSFUL
                    }
                    cursor.close()

                    if (!ok || !target.exists()) {
                        promise.reject("E_DOWNLOAD", "La descarga de la actualización falló")
                        return
                    }

                    try {
                        val uri = FileProvider.getUriForFile(
                            ctx,
                            "${ctx.packageName}.provider",
                            target,
                        )
                        val installIntent = Intent(Intent.ACTION_VIEW).apply {
                            setDataAndType(uri, "application/vnd.android.package-archive")
                            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        }
                        ctx.startActivity(installIntent)
                        promise.resolve(true)
                    } catch (e: Exception) {
                        promise.reject("E_INSTALL", e)
                    }
                }
            }

            val filter = IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE)
            if (Build.VERSION.SDK_INT >= 34 && ctx.applicationInfo.targetSdkVersion >= 34) {
                ctx.registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED)
            } else {
                ctx.registerReceiver(receiver, filter)
            }
        } catch (e: Exception) {
            promise.reject("E_DOWNLOAD_START", e)
        }
    }
}

class BuriUpdaterPackage : ReactPackage {
    override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
        listOf(BuriUpdaterModule(reactContext))

    override fun createViewManagers(
        reactContext: ReactApplicationContext,
    ): List<ViewManager<*, *>> = emptyList()
}
