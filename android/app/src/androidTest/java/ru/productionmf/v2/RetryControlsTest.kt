package ru.productionmf.v2

import android.app.Activity
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.core.app.ActivityOptionsCompat
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class MaterialRetryTest {
    @get:Rule val compose = createComposeRule()

    @Test fun refreshKeepsDisplayedWorkshopWhenAccessChangesDuringAnOlderRead() {
        val network = NetworkRoutes().changes
        val master = Profile("Мастер", "supervisor", listOf("А"))
        val profile = mutableStateOf<Profile?>(master)
        val a = QueueWorkshop("a", "А")
        val b = QueueWorkshop("b", "Б")
        val initial = OperatorQueueSnapshot(listOf(a), a.id, listOf(QueueOperation("Замес", "ПЗ")))
        val release = CompletableDeferred<Unit>()
        val finished = CompletableDeferred<Unit>()
        val requests = mutableListOf<String?>()
        compose.setContent {
            val selection = remember { mutableStateOf<String?>(null) }
            // Recreate the queue controls while keeping the same signed-in session.
            Column {
                key(profile.value?.role) {
                    WorkshopQueueScreen(profile.value, network, selection = selection) { selected ->
                        requests += selected
                        when (requests.size) {
                            1 -> initial
                            2 -> withContext(NonCancellable) {
                                release.await()
                                finished.complete(Unit)
                                initial
                            }
                            else -> OperatorQueueSnapshot(listOf(b), selected ?: b.id, emptyList(), denied = selected == a.id)
                        }
                    }
                }
            }
        }
        try {
            compose.onNodeWithText("Выбран участок · А").assertExists()
            compose.onNodeWithText("Обновить очередь").performClick()
            compose.onNodeWithText("Загрузка очереди…").assertExists()
            compose.runOnIdle {
                assertEquals(2, requests.size)
                profile.value = null
            }
            compose.onNodeWithText("Подтвердите полномочия по Wi-Fi").assertExists()
            compose.runOnIdle { profile.value = master.copy(workshops = listOf("Б")) }
            val denied = compose.onNodeWithText("Участок больше не закреплён за вами.")
            denied.assertExists()
            release.complete(Unit)
            compose.waitUntil { finished.isCompleted }
            denied.assertExists()
            compose.onNodeWithText("Замес").assertDoesNotExist()
            compose.onNodeWithText("На этот участок пока ничего не выдано.").assertDoesNotExist()
            compose.runOnIdle { assertEquals(listOf(null, "a", "a"), requests) }
        } finally {
            release.complete(Unit)
        }
    }

    @Test fun openMaterialRequestSurvivesQueueRefreshUntilAccessIsWithdrawn() {
        val routes = NetworkRoutes()
        val profile = mutableStateOf(Profile("Мастер", "supervisor", listOf("Цех")))
        val row = QueueOperation("Замес", "order", operationId = "operation", materialRequestVersion = "version")
        val queue = OperatorQueueSnapshot(listOf(QueueWorkshop("site", "Цех")), "site", listOf(row))
        val response = CompletableDeferred<MaterialRequestReceipt?>()
        val reads = mutableListOf<String?>()
        var refreshes = 0
        compose.setContent {
            Column {
                WorkshopQueueScreen(profile.value, routes.changes, requestMaterials = { target, key ->
                    assertEquals(MaterialRequestTarget("order", "version", "operation", "site"), target)
                    reads += key
                    response.await()
                }) {
                    refreshes++
                    if (profile.value.assignmentIds == null) queue else queue.copy(revision = "2")
                }
            }
        }
        compose.onNodeWithText("Запрос материалов · Замес").performClick()
        compose.onNodeWithText("Загрузка квитанции…").assertExists()
        compose.runOnIdle { profile.value = profile.value.copy(assignmentIds = emptySet()) }
        compose.onNodeWithText("Загрузка квитанции…").assertExists()
        compose.runOnIdle {
            assertEquals(2, refreshes)
            response.complete(null)
        }
        compose.onNodeWithText("Отправить запрос").assertIsDisplayed()
        compose.runOnIdle { profile.value = profile.value.copy(role = "operator") }
        compose.onNodeWithText("Отправить запрос").assertDoesNotExist()
        compose.onNodeWithText("Запрос материалов для замеса").assertDoesNotExist()
        compose.runOnIdle { assertEquals(listOf<String?>(null), reads) }
    }

    @Test fun receiptAndRetryReadTheSameKeyWithoutParentRecomposition() {
        val revision = NetworkRoutes().changes
        val target = MaterialRequestTarget("order", "version", "operation", "workshop")
        // Hold the caller composition still while the dialog processes both replies.
        var key: String? = "original"
        val posts = mutableListOf<String?>()
        val warning = "Квитанция не получена. Повтор использует исходный ключ."
        compose.setContent {
            MaterialRequestDialog(target, revision, revision.value, available = true,
                request = { _, retry ->
                    posts += retry
                    if (posts.size == 1) throw java.io.IOException()
                    MaterialRequestReceipt("test", (3..8).map { RequestedMaterial("R$it", "8", "kg") })
                },
                unresolvedKey = { key }, updateKey = { key = it }, close = {})
        }
        compose.onNodeWithText("Повторить отправку").performClick()
        compose.onNodeWithText("Не удалось получить ответ по Wi-Fi.").assertIsDisplayed()
        compose.onNodeWithText(warning).assertIsDisplayed()
        compose.onNodeWithText("Запрос принят · test").assertDoesNotExist()
        compose.onNodeWithText("Повторить отправку").performClick()
        compose.onNodeWithText("Запрос принят · test").assertIsDisplayed()
        for (i in 3..8) compose.onNodeWithText("R$i · 8 kg").assertExists()
        compose.onNodeWithText(warning).assertDoesNotExist()
        compose.onNodeWithText("Повторить отправку").assertDoesNotExist()
        compose.runOnIdle {
            assertEquals(listOf("original", "original"), posts)
            assertEquals(null, key)
        }
    }

    @Test fun repeatedCapabilitiesBetweenCommitAndDisplayKeepTheReceipt() {
        val routes = NetworkRoutes()
        val revision = routes.changes
        routes.wifiReady(1)
        val posts = mutableListOf<String>()
        val reply = CompletableDeferred<MaterialRequestReceipt>()
        val target = MaterialRequestTarget("order", "version", "operation", "workshop")
        compose.setContent {
            val network by revision.collectAsState()
            var key by remember { mutableStateOf<String?>("original") }
            MaterialRequestDialog(target, revision, network, available = true,
                request = { _, retry ->
                    if (retry == null) null else {
                        posts += retry
                        reply.await()
                    }
                },
                unresolvedKey = { key }, updateKey = { key = it }, close = {})
        }
        compose.onNodeWithText("Повторить отправку").performClick()
        compose.runOnIdle { assertEquals(listOf("original"), posts) }
        routes.wifiReady(1)
        compose.waitForIdle()
        reply.complete(MaterialRequestReceipt("test", listOf(RequestedMaterial("item", "8", "kg"))))
        compose.onNodeWithText("item · 8 kg").assertIsDisplayed()
        routes.wifiLost(1)
        compose.onNodeWithText("item · 8 kg").assertDoesNotExist()
        compose.runOnIdle { assertEquals(listOf("original"), posts) }
    }
}

class OriginalControlsTest {
    @Test fun reopenedUploadButtonUsesStoredBytesAndId() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val settings = ServerSettings("https://test.invalid", "Test", "instance", "org", "device")
        val case = java.util.UUID.randomUUID().toString()
        val picked = File.createTempFile("upload-", ".txt", context.cacheDir)
        picked.writeText("synthetic original to corrupt")
        val damaged = runBlocking {
            OriginalUploads(context, settings, "author", "qa", case).stage(Uri.fromFile(picked), emptyList())
        }
        val record = checkNotNull(context.noBackupFilesDir.listFiles()).single { it.name.endsWith("-$damaged.upload") }
        val encrypted = record.readBytes().decodeToString()
        assertTrue("synthetic original to corrupt" !in encrypted && "original" !in encrypted)
        record.writeBytes(byteArrayOf(0))
        picked.writeText("b")
        val id = runBlocking {
            OriginalUploads(context, settings, "author", "qa", case).stage(Uri.fromFile(picked), emptyList())
        }
        check(picked.delete())
        val files = JSONArray()
        val api = object : QualityRequest {
            override fun uploads(caseId: String) = OriginalUploads(context, settings, "author", "qa", caseId)
            override suspend fun request(path: String, body: JSONObject?, key: String?, method: String): JSONObject {
                if (method == "GET") return JSONObject().put("files", files)
                if (path.endsWith("/parts/0")) {
                    assertEquals("Yg==", body?.getString("base64"))
                    return JSONObject().put("stored", true).put("part", 0)
                }
                if (method == "PUT") {
                    assertTrue(path.endsWith("/$id"))
                    val file = checkNotNull(body).put("fileId", id.toString()).put("source", "qa")
                        .put("authorId", "author").put("nextPart", 0)
                    files.put(file)
                    return file
                }
                assertTrue(path.endsWith("/$id/verify"))
                return files.getJSONObject(0).put("verifiedAt", "verified")
            }
        }
        val actions = mutableListOf<suspend (QualityRequest) -> Unit>()
        fun execute() {
            val action = compose.runOnIdle { actions.single().also { actions.clear() } }
            runBlocking { action(api) }
        }
        compose.setContent { Column { OriginalControls(case, true, false, run = { actions.add(it) }) } }
        execute()
        compose.onNodeWithText("Продолжить передачу original").performClick()
        execute()
        compose.onNodeWithText("Продолжить передачу original").assertDoesNotExist()
        compose.onNodeWithText("Скачать original").assertIsDisplayed()
        compose.onNodeWithText("Не удалось открыть сохранённый оригинал").assertIsDisplayed()
        assertEquals(1L, record.length())
    }

    @get:Rule val compose = createComposeRule()

    @Test fun downloadButtonOnlyExportsVerifiedBytesOnRetry() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val document = File.createTempFile("picked-", ".txt", context.cacheDir)
        var pendingRequest: Int? = null
        val picker = object : ActivityResultRegistryOwner {
            override val activityResultRegistry = object : ActivityResultRegistry() {
                override fun <I, O> onLaunch(requestCode: Int, contract: ActivityResultContract<I, O>,
                    input: I, options: ActivityOptionsCompat?) {
                    assertTrue("Expected CreateDocument", contract is ActivityResultContracts.CreateDocument)
                    assertEquals("ready.txt", input)
                    pendingRequest = requestCode
                }
            }
        }
        val files = JSONArray().put(JSONObject().put("name", "pending.txt"))
            .put(JSONObject().put("name", "ready.txt").put("fileId", "ready").put("verifiedAt", "verified")
                .put("sizeBytes", 1).put("sha256", sourceChecksum("b")))
        val actions = mutableListOf<suspend (QualityRequest) -> Unit>()
        fun execute(encoded: String) {
            val action = compose.runOnIdle { actions.single().also { actions.clear() } }
            runBlocking {
                action(QualityRequest { path, _, _, method ->
                    assertEquals("GET", method)
                    when (path) {
                        "/incoming-quality/cases/test/files" -> JSONObject().put("files", files)
                        "/incoming-quality/cases/test/files/ready/parts/0" -> JSONObject().put("base64", encoded)
                        else -> error(path)
                    }
                })
            }
        }
        try {
            compose.setContent {
                CompositionLocalProvider(LocalActivityResultRegistryOwner provides picker) {
                    Column { OriginalControls("test", false, false, run = { actions.add(it) }) }
                }
            }
            execute("")
            compose.onNodeWithText("Скачать pending.txt").assertDoesNotExist()
            val download = compose.onNodeWithText("Скачать ready.txt")
            fun chooseDocument() {
                download.performClick()
                compose.runOnIdle {
                    val code = checkNotNull(pendingRequest) { "Document picker did not launch" }
                    pendingRequest = null
                    val result = Intent().setData(Uri.fromFile(document))
                    check(picker.activityResultRegistry.dispatchResult(code, Activity.RESULT_OK, result))
                    check(actions.size == 1) { "Expected one download after selection, got ${actions.size}" }
                }
            }
            chooseDocument()
            try {
                execute("eA==")
                error("Exported corrupt original")
            } catch (failure: IllegalArgumentException) {
                assertEquals("Проверка целостности оригинала не пройдена", failure.message)
            }
            assertEquals(0L, document.length())
            chooseDocument()
            execute("Yg==")
            assertEquals("b", document.readText())
        } finally {
            document.delete()
        }
    }
}
