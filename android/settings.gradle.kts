pluginManagement {
    resolutionStrategy {
        eachPlugin {
            if (requested.id.id == "com.google.devtools.ksp" && requested.version != null) {
                // Resolve the implementation directly when the KSP marker POM is unavailable.
                useModule("com.google.devtools.ksp:symbol-processing-gradle-plugin:${requested.version}")
            }
        }
    }
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("androidx.*")
                includeGroup("com.google.testing.platform")
            }
        }
        // Use Maven Central's repo1 endpoint because the default endpoint rate-limited CI runners.
        mavenCentral { url = uri("https://repo1.maven.org/maven2/") }
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral { url = uri("https://repo1.maven.org/maven2/") }
    }
}
rootProject.name = "ProductionMFV2"
include(":app")
