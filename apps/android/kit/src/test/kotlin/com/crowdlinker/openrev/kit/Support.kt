package com.crowdlinker.openrev.kit

import java.io.File
import java.nio.file.Files
import java.text.NumberFormat
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.util.Locale
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.fail

/** JUnit wants tests that return nothing. */
fun test(work: suspend CoroutineScope.() -> Unit) = runBlocking { work() }

fun json(text: String): JsonElement = Json.parseToJsonElement(text)
fun item(text: String): JsonObject = json(text) as JsonObject
fun overview(text: String): Report<Metrics> = Report.read(json(text), data = Metrics::read)

fun date(text: String): LocalDate = checkNotNull(day(text)) { text }
fun seconds(time: Double): Instant = Instant.ofEpochMilli((time * 1000).toLong())
fun seconds(time: Long): Instant = Instant.ofEpochSecond(time)
fun later(days: Long = 0, seconds: Long = 0): Instant = Instant.now().plus(Duration.ofDays(days)).plusSeconds(seconds)
val utc: ZoneId = ZoneId.of("UTC")

/** Fails unless `work` does with exactly this problem. */
suspend fun expect(problem: Exception, message: String = "", work: suspend () -> Unit) {
    try {
        work()
    } catch (found: Exception) {
        // Coroutines may hand over a copy, whose cause is the original.
        assertEquals(message, problem, generateSequence<Throwable>(found) { it.cause }.firstOrNull { it == problem } ?: found)
        return
    }
    fail("Nothing went wrong, instead of $problem. $message")
}

suspend fun <T> inFolder(work: suspend (File) -> T): T {
    val folder = Files.createTempDirectory("kit").toFile()
    return try {
        work(folder)
    } finally {
        folder.deleteRecursively()
    }
}

/** Answers with what the test says, in order. */
class Script(vararg steps: Step) : Transport {
    sealed class Step
    class Answer(val status: Int, val body: String, val headers: Map<String, String> = emptyMap()) : Step()
    class Failure(val error: Exception) : Step() {
        constructor(reason: NoAnswer.Reason) : this(NoAnswer(reason))
    }

    private val steps = ArrayDeque(steps.asList())
    val requests = mutableListOf<Request>()

    override suspend fun send(request: Request): Response {
        requests.add(request)
        return when (val step = steps.removeFirstOrNull() ?: Failure(NoAnswer.Reason.UNREACHABLE)) {
            is Answer -> Response(step.status, step.body.encodeToByteArray(), step.headers)
            is Failure -> throw step.error
        }
    }
}

fun ok(body: String) = Response(200, body.encodeToByteArray())
val Request.path: String get() = url.substringBefore('?')

/** Writes other languages for the tests, with what this Java knows. On a device Android's own texts take its place. */
class JavaWriting(private val locale: Locale, private val patterns: Map<String, String> = emptyMap()) : Writing {
    override fun pattern(fields: String) = patterns[fields] ?: throw IllegalArgumentException(fields)
    override fun days(from: LocalDate, to: LocalDate) = throw UnsupportedOperationException()
    override fun compact(value: Double): String =
        NumberFormat.getCompactNumberInstance(locale, NumberFormat.Style.SHORT).apply { maximumFractionDigits = 1 }.format(value)
}
