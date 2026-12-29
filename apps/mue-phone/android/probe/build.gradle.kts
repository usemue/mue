plugins {
    id("com.android.application")
}

android {
    namespace = "com.usemue.phone.probe"
    compileSdk = 37

    defaultConfig {
        applicationId = "com.usemue.phone.probe"
        minSdk = 31
        targetSdk = 37
        versionCode = 1
        versionName = "0.1-probe"
        ndk { abiFilters += "arm64-v8a" }
    }

    // CI signs with a stable debug key from repo secrets, so each new APK installs over the last one.
    // Without MUE_PHONE_KEYSTORE (a local build) the default debug key is used.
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

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions { unitTests.isReturnDefaultValues = true }
}

dependencies {
    implementation(files("libs/sherpa-onnx-2.0.2.aar"))
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.core:core-telecom:1.1.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    testImplementation("junit:junit:4.13.2")
}
