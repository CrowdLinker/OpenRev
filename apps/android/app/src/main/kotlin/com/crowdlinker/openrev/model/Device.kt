package com.crowdlinker.openrev.model

import android.content.Context
import android.icu.text.CompactDecimalFormat
import android.icu.text.DateIntervalFormat
import android.icu.util.DateInterval
import android.icu.util.TimeZone
import android.icu.util.ULocale
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.text.format.DateFormat
import android.util.AtomicFile
import com.crowdlinker.openrev.kit.AccountStore
import com.crowdlinker.openrev.kit.EnglishWriting
import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.kit.NetworkTransport
import com.crowdlinker.openrev.kit.SecretStore
import com.crowdlinker.openrev.kit.Transport
import com.crowdlinker.openrev.kit.Writing
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.time.LocalDate
import java.time.ZoneOffset
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

// What only Android knows: its languages, its Keystore and its network.

/** Dates and short numbers as the person's language writes them. */
class DeviceWriting(private val locale: Locale, private val is24Hour: Boolean) : Writing {
    private val english = EnglishWriting(is24Hour)
    private val patterns = ConcurrentHashMap<String, String>()

    // Android's own, for English too: it knows British and Indian dates.
    override fun pattern(fields: String): String = patterns.getOrPut(fields) {
        val pattern = DateFormat.getBestDateTimePattern(locale, fields.replace("j", if (is24Hour) "H" else "h"))
        // A letter that java.time doesn't know, such as the "in the morning" of some languages.
        if (runCatching { java.time.format.DateTimeFormatter.ofPattern(pattern, locale) }.isSuccess) pattern else english.pattern(fields)
    }

    override fun days(from: LocalDate, to: LocalDate): String {
        fun time(day: LocalDate) = day.atTime(12, 0).toInstant(ZoneOffset.UTC).toEpochMilli()
        val format = DateIntervalFormat.getInstance("yMMMd", ULocale.forLocale(locale)).apply { timeZone = TimeZone.GMT_ZONE }
        return format.format(DateInterval(time(from), time(to)), StringBuffer(), java.text.FieldPosition(0)).toString()
    }

    override fun compact(value: Double): String {
        val format = CompactDecimalFormat.getInstance(locale, CompactDecimalFormat.CompactStyle.SHORT)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            format.setSignificantDigitsUsed(false)
            format.minimumFractionDigits = 0
            format.maximumFractionDigits = 1
            return format.format(value)
        }
        // Android 8 can't be told how many decimals: it makes 20K of 24,500. It does know significant digits, so this takes as many
        // of them as leave one decimal.
        format.setSignificantDigitsUsed(true)
        format.minimumSignificantDigits = 1
        val point = format.decimalFormatSymbols.decimalSeparator
        fun write(digits: Int) = format.apply { maximumSignificantDigits = digits }.format(value)
        return (MOST_DIGITS downTo 2).asSequence().map(::write).firstOrNull { text -> text.substringAfter(point, "").takeWhile(Char::isDigit).length <= 1 } ?: write(1)
    }

    private companion object {
        /** Four before the point, as in 9876.5万, and one after it. */
        const val MOST_DIGITS = 5
    }
}

fun Context.formats(): Formats {
    val locale = resources.configuration.locales[0] ?: Locale.getDefault()
    return Formats(locale, DeviceWriting(locale, DateFormat.is24HourFormat(this)))
}

/**
 * Keys to servers, encrypted with a key that never leaves the device's secure hardware, or Android's Keystore where there is none.
 * The files are where Android's backups don't look, and would be useless on another device.
 */
class KeystoreSecrets(private val folder: File) : SecretStore {
    /** Asking the Keystore takes a moment, and every read of a website needs its key. */
    private val known = ConcurrentHashMap<String, String>()

    private fun key(): SecretKey {
        val store = KeyStore.getInstance(PROVIDER).apply { load(null) }
        (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val purposes = KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER).apply {
            init(
                KeyGenParameterSpec.Builder(ALIAS, purposes).setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256).build(),
            )
        }.generateKey()
    }

    // Ids are the app's own: letters, digits and dashes.
    private fun file(id: String) = AtomicFile(File(folder, id))

    override fun read(id: String): String? = known[id] ?: synchronized(lock) {
        try {
            val data = file(id).readFully()
            val cipher = Cipher.getInstance(TRANSFORMATION).apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, data, 0, IV)) }
            cipher.updateAAD(id.encodeToByteArray())
            cipher.doFinal(data, IV, data.size - IV).decodeToString().also { known[id] = it }
        } catch (_: IOException) {
            null
        } catch (_: GeneralSecurityException) {
            null // The Keystore lost its key: the app says "signed out", and connecting again helps.
        } catch (_: IllegalArgumentException) {
            null
        }
    }

    override fun write(secret: String, id: String): Unit = synchronized(lock) {
        val data = try {
            val cipher = Cipher.getInstance(TRANSFORMATION).apply { init(Cipher.ENCRYPT_MODE, key()) }
            cipher.updateAAD(id.encodeToByteArray())
            cipher.iv + cipher.doFinal(secret.encodeToByteArray())
        } catch (error: GeneralSecurityException) {
            throw IOException(error)
        }
        folder.mkdirs()
        val file = file(id)
        val stream = file.startWrite()
        try {
            stream.write(data)
            file.finishWrite(stream)
        } catch (error: IOException) {
            file.failWrite(stream)
            throw error
        }
        known[id] = secret
    }

    override fun remove(id: String): Unit = synchronized(lock) {
        known.remove(id)
        file(id).delete()
    }

    private companion object {
        const val PROVIDER = "AndroidKeyStore"
        const val ALIAS = "openrev"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV = 12
        val lock = Any()
    }
}

/** The app and its widget share one process, and so one store. */
fun Context.accountStore(secrets: SecretStore = KeystoreSecrets(File(noBackupFilesDir, "keys")), transport: Transport = NetworkTransport()) =
    AccountStore(File(noBackupFilesDir, "accounts"), cacheDir, secrets, transport)

fun Context.watchNetwork() {
    val manager = getSystemService(ConnectivityManager::class.java) ?: return
    NetworkTransport.online = { manager.getNetworkCapabilities(manager.activeNetwork)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true }
}
