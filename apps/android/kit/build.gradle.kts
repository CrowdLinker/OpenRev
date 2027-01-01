import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.kotlin.jvm)
    application
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

kotlin { compilerOptions { jvmTarget = JvmTarget.JVM_17 } }

dependencies {
    api(libs.coroutines.core)
    api(libs.json)
    testImplementation(libs.junit)
    testImplementation(libs.coroutines.test)
}

// Writes the demo's visits and payments as rows for a real OpenRev database (scripts/test-server.mjs loads them).
application { mainClass = "com.crowdlinker.openrev.kit.demo.ExportKt" }

tasks.test {
    // Tests against a real OpenRev run when this names its server.json (scripts/test-server.mjs does that).
    inputs.property("server", providers.environmentVariable("OPENREV_TEST_SERVER").orElse(""))
    testLogging { events("failed", "skipped") }
}
