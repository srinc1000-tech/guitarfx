plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val buildNumber = (project.findProperty("buildNumber") as String?)?.toIntOrNull() ?: 1

android {
    namespace = "com.brainjar.fx"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.lobotone.app"
        minSdk = 29
        targetSdk = 36
        versionCode = buildNumber
        versionName = "0.2.$buildNumber"
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a", "x86_64") }
        externalNativeBuild { cmake { arguments += listOf("-DANDROID_STL=c++_shared") } }
    }

    // Test-build signing key for sideloading (kept in the repo so updates install over each other).
    // A separate private upload key will be used for the Play Store.
    signingConfigs {
        create("sideload") {
            storeFile = file("sideload.keystore")
            storePassword = "brainjarfx"
            keyAlias = "sideload"
            keyPassword = "brainjarfx"
        }
    }
    // "side" is the APK from the website, which updates itself; "play" is for Google Play, which does the updating.
    flavorDimensions += "store"
    productFlavors {
        create("side") { dimension = "store" }
        create("play") { dimension = "store" }
    }
    buildTypes {
        debug { signingConfig = signingConfigs.getByName("sideload") }
        release {
            isMinifyEnabled = false
            // The Play bundle is built unsigned and signed afterwards with the private upload key
            // (which is not stored in this public repo). The sideload APK uses the test key.
            signingConfig = if (project.hasProperty("unsignedBundle")) null else signingConfigs.getByName("sideload")
        }
    }
    externalNativeBuild { cmake { path = file("src/main/cpp/CMakeLists.txt"); version = "3.22.1" } }
    buildFeatures { prefab = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("com.google.oboe:oboe:1.9.0")
    implementation("androidx.webkit:webkit:1.11.0")
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("com.android.billingclient:billing:8.3.0")
}
