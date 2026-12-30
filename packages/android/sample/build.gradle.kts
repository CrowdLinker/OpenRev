import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "com.example.openrev.sample"
    compileSdk = 36
    defaultConfig {
        applicationId = "com.example.openrev.sample"
        minSdk = 23
        targetSdk = 36
        versionCode = 1
        versionName = "1.2.0"
    }
    buildTypes {
        release {
            // Shrunk like a published app, which also tests the SDK's R8 rules. The debug key lets you install it.
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            signingConfig = signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    buildFeatures.compose = true
}

kotlin.compilerOptions.jvmTarget = JvmTarget.JVM_11

dependencies {
    // In your app: implementation("io.github.crowdlinker:openrev-android:0.1.0"), and in settings.gradle.kts, under
    // repositories: maven { url = uri("https://openrev.si/maven"); content { includeGroup("io.github.crowdlinker") } }
    implementation(project(":openrev"))
    implementation(platform("androidx.compose:compose-bom:2024.12.01"))
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.navigation:navigation-compose:2.8.5")
}
