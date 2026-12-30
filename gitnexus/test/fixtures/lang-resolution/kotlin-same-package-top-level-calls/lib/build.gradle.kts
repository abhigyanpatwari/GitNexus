plugins {
    kotlin("multiplatform")
    id("com.android.library")
}

kotlin {
    sourceSets.commonMain.dependencies {
        implementation(project(":other"))
    }
    jvm()
    androidTarget()
    iosArm64()
    iosSimulatorArm64()
}
