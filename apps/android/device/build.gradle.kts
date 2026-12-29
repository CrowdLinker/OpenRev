import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// Tests for a phone or an emulator. They're an app of their own that uses OpenRev like a person does, so what they test is
// exactly the APK that people install.
plugins { alias(libs.plugins.android.test) }

android {
    namespace = "com.crowdlinker.openrev.device"
    compileSdk {
        version = release(37) { minorApiLevel = 1 }
    }
    targetProjectPath = ":app"
    experimentalProperties["android.experimental.self-instrumenting"] = true

    defaultConfig {
        minSdk = 26
        targetSdk = 36
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildTypes {
        create("preview") {
            isDebuggable = true
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin { compilerOptions { jvmTarget = JvmTarget.JVM_17 } }

androidComponents { beforeVariants { it.enable = it.buildType == "preview" } }

dependencies {
    implementation(libs.androidx.test.runner)
    implementation(libs.androidx.test.junit)
    implementation(libs.uiautomator)
}
