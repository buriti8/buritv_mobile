# Add project specific ProGuard rules here.
# By default, the flags in this file are appended to flags specified
# in /usr/local/Cellar/android-sdk/24.3.3/tools/proguard/proguard-android.txt
# You can edit the include path and order by changing the proguardFiles
# directive in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# Add any project specific keep options here:

# VLC: libvlc llama a sus clases Java desde código nativo (JNI)
-keep class org.videolan.** { *; }
-dontwarn org.videolan.**
-keep class com.yuanzhou.vlc.** { *; }

# Decodificador de audio FFmpeg: ExoPlayer lo carga por reflexión y usa JNI
-keep class androidx.media3.decoder.ffmpeg.** { *; }

# Módulos nativos propios (BuriPip, BuriSystem)
-keep class com.buritv.** { *; }

# Hot Updater: el bundle se carga por reflexión
-keep class com.hotupdater.** { *; }

# OneSignal (opentelemetry): anotación solo de compilación
-dontwarn com.google.auto.value.**
