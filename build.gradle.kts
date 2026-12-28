plugins {
    kotlin("jvm") version "2.4.0"
    id("com.vanniktech.maven.publish") version "0.37.0"
    kotlin("plugin.serialization") version "2.4.0"
}

group = "dev.daika"
version = "1.7.0"

repositories {
    mavenCentral()
}

mavenPublishing {
    publishToMavenCentral()
    signAllPublications()

    pom {
        name.set("DAVY Parsers")
        description.set("Kotlin/JVM library for extracting video streams, subtitles, and skip intervals from iframe players using an embedded QuickJS runtime.")
        url.set("https://github.com/AsfhtgkDavid/davy-parsers")

        licenses {
            license {
                name.set("Affero General Public License v3.0")
                url.set("https://www.gnu.org/licenses/agpl-3.0.html")
            }
        }
        developers {
            developer {
                id.set("AsfhtgkDavid")
                name.set("David Lishchyshen")
                email.set("david@daika.dev")
            }
        }
        scm {
            connection.set("scm:git:git://github.com/AsfhtgkDavid/davy-parsers.git")
            developerConnection.set("scm:git:ssh://github.com/AsfhtgkDavid/davy-parsers.git")
            url.set("https://github.com/AsfhtgkDavid/davy-parsers")
        }
    }
}

dependencies {
    api(platform("com.squareup.okhttp3:okhttp-bom:5.4.0"))
    api("com.squareup.okhttp3:okhttp")

    implementation("io.github.dokar3:quickjs-kt:1.0.19")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.11.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.11.0")
    testImplementation(kotlin("test"))
}

val minifyScripts by tasks.registering {
    val inputDir = layout.projectDirectory.dir("scripts")
    val outputDir = layout.buildDirectory.dir("generated/minified-scripts")

    inputs.dir(inputDir)
    outputs.dir(outputDir)

    doLast {
        val out = outputDir.get().asFile
        out.deleteRecursively()
        out.mkdirs()

        inputDir.asFileTree.matching { include("**/*.js") }.forEach { file ->
            val relPath = file.relativeTo(inputDir.asFile)
            val targetFile = out.resolve(relPath)
            targetFile.parentFile.mkdirs()

            val process = ProcessBuilder(
                "npx", "--yes", "terser",
                file.absolutePath,
                "--compress",
                "--mangle",
                "-o", targetFile.absolutePath
            ).inheritIO().start()

            check(process.waitFor() == 0) { "Terser failed for ${file.name}" }
        }
    }
}

sourceSets {
    main {
        resources {
            srcDir(minifyScripts)
        }
    }
}

kotlin {
    jvmToolchain(21)
}

tasks.test {
    useJUnitPlatform()
}