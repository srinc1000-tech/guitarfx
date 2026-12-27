plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val buildNumber = (project.findProperty("buildNumber") as String?)?.toIntOrNull() ?: 1

android {
    namespace = "com.lobotone.graph"
    compileSdk = 36
    defaultConfig {
        applicationId = "com.lobotone.graph"
        minSdk = 29
        targetSdk = 36
        versionCode = buildNumber
        versionName = "1.0.$buildNumber"
    }
    // The website version's key, the same as Loboto-Tone's; it is public so that every build can update the last.
    signingConfigs {
        create("sideload") {
            storeFile = file("sideload.keystore")
            storePassword = "brainjarfx"
            keyAlias = "sideload"
            keyPassword = "brainjarfx"
        }
    }
    buildTypes { release { isMinifyEnabled = false; signingConfig = signingConfigs.getByName("sideload") } }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("androidx.webkit:webkit:1.11.0")
    implementation("androidx.core:core-ktx:1.13.1")
}
