package com.crowdlinker.openrev

import com.crowdlinker.openrev.kit.Formats
import com.crowdlinker.openrev.model.DeviceWriting
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.Locale

/** Short numbers come from Android itself, and each version of it has its own way with them. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 27, 28, 33, 36])
class WritingTest {
    private fun written(language: String, vararg values: Double) = DeviceWriting(Locale.forLanguageTag(language), false).let { writing ->
        // A space that doesn't break is as good as any other.
        values.map { writing.compact(it).replace('\u00A0', ' ') }
    }

    @Test fun shortNumbersKeepADecimal() {
        assertEquals(
            listOf("10K", "11.7K", "12.3K", "24.5K", "100K", "123.5K", "999.9K", "1M", "1.4M", "48.2M", "987.7B", "29.6T"),
            written("en-US", 10_000.0, 11_700.0, 12_345.0, 24_500.0, 99_960.0, 123_456.0, 999_949.0, 999_960.0, 1_449_000.0, 48_200_000.0, 987_654_321_012.0, 29.6e12),
        )
        assertEquals(listOf("1,4 Mio.", "48,2 Mio."), written("de-DE", 1_449_000.0, 48_200_000.0))
        assertEquals(listOf("2.5万", "4820万", "9876.5万"), written("ja-JP", 24_600.0, 48_200_000.0, 98_765_000.0))
    }

    @Test fun shortAmounts() {
        val formats = Formats(Locale.US, DeviceWriting(Locale.US, false))
        assertEquals("$24.5K", formats.money(2_450_000.0, "USD"))
        assertEquals("-$24.5K", formats.money(-2_450_000.0, "USD"))
        assertEquals("¥987.7B", formats.money(987_654_321_012.0, "JPY"))
        assertEquals("11.7K", formats.count(11_700L))
    }
}
