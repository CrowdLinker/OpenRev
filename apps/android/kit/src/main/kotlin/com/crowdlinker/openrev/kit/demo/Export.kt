package com.crowdlinker.openrev.kit.demo

import java.io.File
import java.time.Instant

/** Usage: `./gradlew :kit:run --args="<file> [seconds ahead]"`. Not to the standard output, where Gradle has its say too. */
fun main(arguments: Array<String>) {
    val file = File(arguments.firstOrNull() ?: error("Say which file to write the rows to"))
    file.bufferedWriter().use { writer ->
        DemoExport.rows(Instant.now(), arguments.getOrNull(1)?.toDouble() ?: 0.0) { row -> writer.append(row).append('\n') }
    }
}
