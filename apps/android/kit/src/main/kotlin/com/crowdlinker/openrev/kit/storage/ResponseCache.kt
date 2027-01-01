package com.crowdlinker.openrev.kit

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** Writes a file whole or not at all. */
internal fun File.writeWhole(data: ByteArray) {
    parentFile?.mkdirs()
    val draft = File.createTempFile("draft", null, parentFile)
    try {
        draft.writeBytes(data)
        Files.move(draft.toPath(), toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
    } finally {
        draft.delete()
    }
}

/**
 * Answers from servers, saved so the app opens with numbers instead of spinners and works offline.
 *
 * They hold visitors' names and emails, so they are in the app's own folder, stay out of backups and go away when their server is
 * removed.
 *
 * @param limit how many answers to keep per owner, about. The latest ones stay.
 */
class ResponseCache(private val folder: File, private val limit: Int = 300) {
    data class Key(val owner: String, val request: String)

    class Entry(val data: ByteArray, val date: Instant)

    private val lock = Mutex()
    private var writes = 0

    /** When an owner's answers were deleted. What was asked before must not come back with a late answer. */
    private val forgotten = mutableMapOf<String, Instant>()

    /** `key/website` is a folder in the key's folder, so both can be deleted by themselves. */
    private fun folder(owner: String): File = owner.split('/').fold(folder) { parent, part -> File(parent, fileName(part)) }

    private fun isForgotten(owner: String, date: Instant): Boolean {
        val parts = owner.split('/')
        return parts.indices.any { index -> forgotten[parts.take(index + 1).joinToString("/")]?.let { date <= it } ?: false }
    }

    private fun file(key: Key) = File(folder(key.owner), fileName(key.request) + ".json")

    private suspend fun <T> exclusively(work: () -> T): T = withContext(Dispatchers.IO) { lock.withLock { work() } }

    suspend fun read(key: Key): Entry? = exclusively {
        val file = file(key)
        try {
            if (file.isFile) Entry(file.readBytes(), Instant.ofEpochMilli(file.lastModified())) else null
        } catch (_: IOException) {
            null
        }
    }

    /** `date` is when it was asked for. */
    suspend fun write(data: ByteArray, key: Key, date: Instant = Instant.now()) = exclusively {
        if (isForgotten(key.owner, date)) return@exclusively
        val file = file(key)
        try {
            file.writeWhole(data)
            file.setLastModified(date.toEpochMilli())
        } catch (_: IOException) {
            return@exclusively // Saved data is a convenience: a full disk shouldn't break the app.
        }
        writes += 1
        if (writes % 50 == 0) prune(key.owner)
    }

    suspend fun remove(key: Key) = exclusively<Unit> { file(key).delete() }

    /** Deletes everything of an owner, and of the websites below it. `forGood` also refuses whatever still comes. */
    suspend fun removeAll(owner: String, forGood: Boolean = false) = exclusively<Unit> {
        forgotten[owner] = if (forGood || forgotten[owner] == Instant.MAX) Instant.MAX else Instant.now()
        folder(owner).deleteRecursively()
    }

    internal fun prune(owner: String) {
        val files = folder(owner).listFiles { file -> file.extension == "json" }.orEmpty()
        if (files.size > limit) files.sortedByDescending { it.lastModified() }.drop(limit).forEach { it.delete() }
    }

    companion object {
        /** A stable name for any text: FNV-1a over two seeds. */
        internal fun fileName(text: String): String {
            fun hash(seed: ULong) = text.encodeToByteArray().fold(seed) { hash, byte -> (hash xor byte.toUByte().toULong()) * 0x100_0000_01b3uL }
            return hash(0xcbf29ce484222325uL).toString(36) + hash(0x9e3779b97f4a7c15uL).toString(36)
        }
    }
}
