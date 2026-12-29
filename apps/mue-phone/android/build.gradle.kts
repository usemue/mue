buildscript {
    dependencies {
        // AGP 9.5.2 bundles Kotlin 2.2.10 for its built-in Kotlin support; pin the current stable one.
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.4.21")
    }
}

plugins {
    id("com.android.application") version "9.5.2" apply false
}
