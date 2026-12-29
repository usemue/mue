plugins {
    id("com.android.application")
}

android {
    namespace = "com.usemue.phone.walk"
    compileSdk = 37

    defaultConfig {
        applicationId = "com.usemue.phone.walk"
        minSdk = 31
        targetSdk = 37
        versionCode = 1
        versionName = "0.1-walk"
    }

    // The debug build is for local development: the default debug key, or MUE_PHONE_KEYSTORE's, as the probe.
    val keystore = System.getenv("MUE_PHONE_KEYSTORE")
    if (keystore != null) {
        signingConfigs.getByName("debug") {
            storeFile = file(keystore)
            storeType = "PKCS12"
            storePassword = System.getenv("MUE_PHONE_KEYSTORE_PASSWORD")
            keyAlias = "mue-phone-debug"
            keyPassword = System.getenv("MUE_PHONE_KEYSTORE_PASSWORD")
        }
    }

    // The release build is the one people install, signed with the key scripts/build-apks.sh picks. Without one it is
    // left unsigned, and no phone installs it.
    val releaseKeystore = System.getenv("MUE_PHONE_RELEASE_KEYSTORE")
    if (releaseKeystore != null) {
        signingConfigs.create("release") {
            storeFile = file(releaseKeystore)
            storeType = "PKCS12"
            storePassword = System.getenv("MUE_PHONE_RELEASE_KEYSTORE_PASSWORD")
            keyAlias = System.getenv("MUE_PHONE_RELEASE_KEY_ALIAS")
            keyPassword = System.getenv("MUE_PHONE_RELEASE_KEYSTORE_PASSWORD")
        }
    }
    buildTypes.getByName("release") {
        signingConfig = signingConfigs.findByName("release")
        // The same sources make the same APK, in a git checkout or an export of one.
        vcsInfo.include = false
    }
    // An encrypted block only Google can read, different in every build.
    dependenciesInfo.includeInApk = false

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation(project(":walk-core"))
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
}
