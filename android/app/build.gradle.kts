plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val ksFile = System.getenv("RC_KEYSTORE_FILE")

android {
    namespace = "com.routecast.player"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.routecast.player"
        minSdk = 23
        targetSdk = 34
        versionCode = (System.getenv("RC_VERSION_CODE") ?: "1").toInt()
        versionName = "1.1." + (System.getenv("RC_VERSION_CODE") ?: "0")
        buildConfigField("String", "PLAYER_URL", "\"https://app.routecast.in/player/\"")
        // 32-bit ARM runs on both 32-bit and 64-bit TVs and keeps the app to one engine copy.
        ndk { abiFilters += listOf("armeabi-v7a") }
    }

    signingConfigs {
        if (ksFile != null) {
            create("release") {
                storeFile = file(ksFile)
                storePassword = System.getenv("RC_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("RC_KEY_ALIAS")
                keyPassword = System.getenv("RC_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            // Without a release key (first builds), sign with the debug key so the file still installs.
            signingConfig = if (ksFile != null) signingConfigs.getByName("release") else signingConfigs.getByName("debug")
        }
    }

    buildFeatures { buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    // The app's own web engine, used on TVs whose built-in web engine cannot run pages.
    implementation("org.mozilla.geckoview:geckoview:128.+")
}
