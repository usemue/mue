import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// The walk app's logic, with no Android imports: the Mue client, the conversation with one lead, the recording made
// of several stretches, and the outbox. The app is a thin shell around it; its JVM tests run here.
plugins {
    id("org.jetbrains.kotlin.jvm")
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

kotlin {
    compilerOptions { jvmTarget.set(JvmTarget.JVM_17) }
}

dependencies {
    // The JSON tree API only: no serialization compiler plugin.
    api("org.jetbrains.kotlinx:kotlinx-serialization-json:1.13.0")
    api("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.11.0")
    testImplementation("junit:junit:4.13.2")
}

tasks.test {
    // The end-to-end run against two throwaway Mue servers (e2e/run.sh) passes its servers here; without it, it is skipped.
    System.getenv("MUE_E2E_FILE")?.let { environment("MUE_E2E_FILE", it) }
    testLogging { events("passed", "skipped", "failed"); showStandardStreams = true }
}
