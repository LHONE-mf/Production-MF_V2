package ru.productionmf.v2

import android.app.Application
import android.os.ParcelFileDescriptor
import android.util.Base64
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeNotNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.atomic.AtomicBoolean

@RunWith(AndroidJUnit4::class)
class OperatorQueueTest {
    @OptIn(ExperimentalTestApi::class)
    @get:Rule
    // Network completions must enqueue recomposition for the UI test clock to drain on main.
    val compose = createEmptyComposeRule(effectContext = StandardTestDispatcher())
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val application = instrumentation.targetContext.applicationContext as Application

    private fun fixture(): JSONObject {
        val value = InstrumentationRegistry.getArguments().getString("mfOperatorQueueFixture")
        assumeNotNull(value)
        return JSONObject(String(Base64.decode(checkNotNull(value), Base64.DEFAULT), Charsets.UTF_8))
    }

    private fun await(text: String) {
        try {
            compose.waitUntil(40_000) {
                compose.onAllNodesWithText(text).fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
            }
        } catch (timeout: androidx.compose.ui.test.ComposeTimeoutException) {
            throw AssertionError("Ожидался текст: $text", timeout)
        }
    }

    private fun press(text: String) {
        await(text)
        compose.onNodeWithText(text).performScrollTo().performClick()
    }

    private fun type(label: String, value: String, mark: (String) -> Unit = {}) {
        val enabledField = hasText(label) and isEnabled()
        mark("first field semantics begin")
        compose.waitUntil(40_000) {
            compose.onAllNodes(enabledField).fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
        }
        mark("first field semantics end; scroll begin")
        val field = compose.onNode(enabledField).performScrollTo()
        mark("first field scroll end; input begin")
        field.performTextInput(value)
        mark("first field input end")
    }

    private fun wifi(enabled: Boolean) {
        val action = if (enabled) "enable" else "disable"
        val command = instrumentation.uiAutomation.executeShellCommand("svc wifi $action")
        ParcelFileDescriptor.AutoCloseInputStream(command).use { it.readBytes() }
    }

    private fun awaitTestServer(origin: String) = runBlocking {
        WifiApi(application).use { api ->
            kotlinx.coroutines.withTimeout(45_000) {
                while (true) {
                    try {
                        assertEquals("test", api.request(origin, "/environment").getString("environment"))
                        break
                    } catch (_: WifiUnavailable) {
                        kotlinx.coroutines.delay(250)
                    } catch (error: java.io.IOException) {
                        if (error is ApiRejected || error is javax.net.ssl.SSLException) throw error
                        kotlinx.coroutines.delay(250)
                    }
                }
            }
        }
    }

    @Test fun signedInStaffSeeOnlyTheirCurrentWorkshopQueue() {
        val fixture = fixture()
        fun mark(stage: String) { android.util.Log.i("MFQueueTest", "stage=$stage") }
        mark("fixture loaded")
        val origin = fixture.getString("origin")
        val org = fixture.getString("organizationId")
        val password = fixture.getString("password")
        val stage = fixture.getString("stage")
        val vault = Vault(application)
        val office = ServerFlowTest.Office(fixture.getString("officeOrigin"))
        val source = fixture.getString("source")
        val empty = fixture.getString("empty")
        val employee = fixture.getString("first")
        fun scope(vararg workshops: String) = runBlocking {
            office.request("/employees/$employee", JSONObject()
                .put("workshopIds", JSONArray(workshops.toList())), method = "PATCH")
        }
        fun login(account: String) {
            type("Логин", account)
            type("Пароль", password)
            press("Войти")
            press("Очередь участка")
        }
        val testThread = Thread.currentThread()
        val uiThread = android.os.Looper.getMainLooper().thread
        ActivityScenario.launch(MainActivity::class.java).use {
            val watchdog = java.util.Timer("queue-setup-diagnostics", true)
            try {
                mark("device setup")
                watchdog.schedule(object : java.util.TimerTask() {
                    override fun run() {
                        for ((role, thread) in listOf("UI" to uiThread, "instrumentation" to testThread)) {
                            android.util.Log.i("MFQueueStack", "role=$role state=${thread.state}")
                            thread.stackTrace.take(32).forEach { android.util.Log.i("MFQueueStack", "role=$role at $it") }
                        }
                    }
                }, 60_000L)
                type("HTTPS-адрес", origin, ::mark)
                type("UUID организации", org)
                press("Подключиться")
                press("Зарегистрировать устройство")
                await("Проверить одобрение")
                val device = checkNotNull(vault.settings()).deviceId
                runBlocking {
                    office.request("/auth/login", JSONObject().put("organizationId", org)
                        .put("login", "queue-chief").put("password", password))
                    office.request("/devices/$device/decision", JSONObject()
                        .put("status", "approved").put("reason", "Synthetic operator queue"))
                    office.request("/operations/${fixture.getString("operation")}/assignment", JSONObject()
                        .put("employeeId", employee).put("reason", "Учебное назначение"))
                }
                press("Проверить одобрение")
                watchdog.cancel()
                login("queue-a")
                await(stage)
                await("Выдано")
                await("Назначено вам")
                await("Выданные операции. Выдача не разрешает запуск.")
                compose.onNodeWithText("Запустить", substring = true).assertDoesNotExist()
                press("Б · Пусто")
                await("На этот участок пока ничего не выдано.")
                compose.onNodeWithText(stage).assertDoesNotExist()
                press("А · Выдано")
                await(stage)
                await("Назначено вам")
                scope(empty)
                press("Обновить очередь")
                await("Участок больше не закреплён за вами.")
                compose.onNodeWithText("Назначено вам").assertDoesNotExist()
                runBlocking {
                    val secret = checkNotNull(vault.session())
                    WifiApi(application).use { api ->
                        val rejection = runCatching {
                            api.readArray(origin, "/operations/my-assignments?workshopId=$source", secret)
                        }.exceptionOrNull() as ApiRejected
                        assertEquals(404, rejection.status)
                    }
                }
                scope(source, empty)
                press("Обновить очередь")
                await("Назначено вам")

                wifi(false)
                await("Очередь участка доступна при подключении к серверу по Wi-Fi.")
                compose.onNodeWithText(stage).assertDoesNotExist()
                press("На главный экран")
                press("Выйти")
                await("Вход сотрудника")
                compose.onNodeWithText("Обновить очередь").assertDoesNotExist()
                wifi(true)
                awaitTestServer(origin)
                login("queue-b")
                await(stage)
                await("Выдано")
                compose.onNodeWithText("Назначено вам").assertDoesNotExist()
                compose.onNodeWithText("Б · Пусто").assertDoesNotExist()
                press("На главный экран")
                press("Выйти")
                mark("master login")
                login("queue-master")
                await(stage)
                compose.onNodeWithText("Назначено вам").assertDoesNotExist()
                compose.onNodeWithText("Б · Пусто").assertDoesNotExist()
                await("Приоритет ПЗ: Высокий")
                compose.onNodeWithText("Ниже · Учебная стадия high").assertDoesNotExist()

                val settings = checkNotNull(vault.settings())
                val masterToken = checkNotNull(vault.session())
                fun readQueue() = runBlocking {
                    WifiApi(application).use { api ->
                        val (rows, revision) = api.readQueue(origin, source, masterToken)
                        List(rows.length(), rows::getJSONObject) to checkNotNull(revision)
                    }
                }
                fun ids(rows: List<JSONObject>) = rows.map { it.getString("operationId") }
                fun confirmMove() {
                    val confirmation = hasText("Подтвердить перестановку") and isEnabled()
                    compose.waitUntil(40_000) {
                        val button = compose.onNode(confirmation)
                        if (compose.onAllNodes(confirmation).fetchSemanticsNodes(atLeastOneRootRequired = false).isEmpty()) {
                            false
                        } else {
                            try {
                                button.performSemanticsAction(SemanticsActions.OnClick)
                                true
                            } catch (changed: AssertionError) {
                                if (!changed.message.orEmpty().contains("could not find any node")) throw changed
                                false
                            }
                        }
                    }
                    compose.onNodeWithText("Подтвердить перестановку").assertDoesNotExist()
                }
                fun awaitReceipt(reason: String, count: Int, status: Int = 200): JSONArray = runBlocking {
                    WifiApi(application).use { api ->
                        checkNotNull(kotlinx.coroutines.withTimeoutOrNull(10_000) {
                            var receipts = api.request(origin, "/__queue_probe").getJSONArray(reason)
                            while (receipts.length() < count) {
                                kotlinx.coroutines.delay(100)
                                receipts = api.request(origin, "/__queue_probe").getJSONArray(reason)
                            }
                            assertEquals(count, receipts.length())
                            assertEquals(status, receipts.getJSONObject(count - 1).getInt("status"))
                            receipts
                        }) { "Нет $count ответов сервера для причины «$reason»" }
                    }
                }
                mark("material request UI")
                val materialAction = "Запрос материалов · $stage"
                press(materialAction)
                await("Отправить запрос")
                compose.onNodeWithText("Отправить запрос").performClick()
                mark("await committed POST")
                val committed = awaitReceipt("Запрос материалов", 1, 201).getJSONObject(0)
                assertEquals(true, committed.getBoolean("waiting"))
                wifi(false)
                await("Ожидание актуальной очереди участка…")
                compose.onNodeWithText("Повторить отправку").assertDoesNotExist()
                mark("offline back")
                val back = instrumentation.uiAutomation.executeShellCommand("input keyevent KEYCODE_BACK")
                ParcelFileDescriptor.AutoCloseInputStream(back).use { it.readBytes() }
                await("На главный экран")
                compose.onNodeWithText("Запрос материалов для замеса").assertDoesNotExist()
                wifi(true)
                awaitTestServer(origin)
                mark("reopen after Wi-Fi")
                press(materialAction)
                await("Повторить отправку")
                awaitReceipt("Запрос материалов", 1, 201)
                compose.onNodeWithText("Повторить отправку").performClick()
                val quantity = "${fixture.getString("item")} · 8 kg"
                await(quantity)
                mark("await replay")
                val accepted = awaitReceipt("Запрос материалов", 2, 201).getJSONObject(1)
                for (field in listOf("key", "path", "body")) {
                    assertEquals(committed.getString(field), accepted.getString(field))
                }
                await("Закрыть")
                compose.onNodeWithText("Закрыть").performClick()
                press(materialAction)
                await(quantity)
                await("Закрыть")
                compose.onNodeWithText("Закрыть").performClick()

                mark("reorder checks")
                val (before, _) = readQueue()
                assertEquals(listOf("high", "normal", "normal"), before.map { it.getString("priority") })
                press("Ниже · ${before[1].getString("stage")}")
                await("Причина перестановки")
                compose.onNodeWithText("Причина перестановки").performTextInput("Проверка порядка")
                confirmMove()
                val firstReceipt = awaitReceipt("Проверка порядка", 1).getJSONObject(0)
                assertEquals(true, firstReceipt.getBoolean("waiting"))
                wifi(false)
                await("Очередь участка доступна при подключении к серверу по Wi-Fi.")
                compose.onNodeWithText("Порядок подтверждён сервером.").assertDoesNotExist()
                wifi(true)
                awaitTestServer(origin)
                await("Повторить перестановку")
                awaitReceipt("Проверка порядка", 1)
                press("Повторить перестановку")
                await("Порядок подтверждён сервером.")
                val replay = awaitReceipt("Проверка порядка", 2).getJSONObject(1)
                for (field in listOf("key", "revision", "path", "body")) {
                    assertEquals(firstReceipt.getString(field), replay.getString(field))
                }
                val (swapped, revision) = readQueue()
                assertEquals(ids(listOf(before[0], before[2], before[1])), ids(swapped))

                press("Ниже · ${swapped[1].getString("stage")}")
                await("Причина перестановки")
                compose.onNodeWithText("Причина перестановки").performTextInput("Запоздалый запрос")
                val command = QueueCommand(QueueMove(swapped[1].getString("operationId"), 2, revision),
                    "Конкурирующая перестановка")
                runBlocking {
                    WifiApi(application).use { api ->
                        sendQueueCommand(api, settings, masterToken, command)
                        sendQueueCommand(api, settings, masterToken, command)
                    }
                }
                confirmMove()
                await("Очередь изменилась. Показан актуальный порядок.")
                assertEquals(ids(before), ids(readQueue().first))
                await("Ниже · ${before[1].getString("stage")}")

                press("Ниже · ${before[1].getString("stage")}")
                await("Причина перестановки")
                compose.onNodeWithText("Причина перестановки").performTextInput("Отзыв участка")
                confirmMove()
                mark("workshop revocation")
                awaitReceipt("Отзыв участка", 1)
                wifi(false)
                await("Очередь участка доступна при подключении к серверу по Wi-Fi.")
                wifi(true)
                awaitTestServer(origin)
                await("Повторить перестановку")

                press("Выбран участок · А · Выдано")
                await("Повторить перестановку")
                runBlocking {
                    val secret = checkNotNull(vault.session())
                    WifiApi(application).use { api ->
                        for ((path, status) in listOf(
                            "/operations?workshopId=$empty" to 404,
                            "/operations/my-assignments?workshopId=$source" to 403,
                        )) {
                            val rejection = runCatching { api.readArray(origin, path, secret) }.exceptionOrNull() as ApiRejected
                            assertEquals(status, rejection.status)
                        }
                    }
                    office.request("/employees/${fixture.getString("supervisor")}",
                        JSONObject().put("workshopIds", JSONArray(listOf(empty))), method = "PATCH")
                    WifiApi(application).use { api ->
                        val rejection = runCatching {
                            sendQueueCommand(api, settings, masterToken, command)
                        }.exceptionOrNull() as ApiRejected
                        assertEquals(404, rejection.status)
                    }
                }
                press("Обновить очередь")
                await("Участок больше не закреплён за вами.")
                compose.onNodeWithText(stage).assertDoesNotExist()
                compose.onNodeWithText("Повторить перестановку").assertDoesNotExist()
                compose.onNodeWithText(materialAction).assertDoesNotExist()
                compose.onNodeWithText(quantity).assertDoesNotExist()
                runBlocking {
                    office.request("/employees/${fixture.getString("supervisor")}",
                        JSONObject().put("workshopIds", JSONArray(listOf(source))), method = "PATCH")
                }
                press("Обновить очередь")
                await(stage)
                compose.onNodeWithText("Повторить перестановку").assertDoesNotExist()
                awaitReceipt("Отзыв участка", 1)

                wifi(false)
                await("Очередь участка доступна при подключении к серверу по Wi-Fi.")
                press("На главный экран")
                press("Выйти")
                await("Вход сотрудника")
                wifi(true)
                awaitTestServer(origin)
                mark("operator after offline logout")
                login("queue-a")
                await(stage)
                await("Назначено вам")
                compose.onNodeWithText("Повторить перестановку").assertDoesNotExist()
                compose.onNodeWithText(materialAction).assertDoesNotExist()
                compose.onNodeWithText(quantity).assertDoesNotExist()
                compose.onNodeWithText("Приоритет ПЗ:", substring = true).assertDoesNotExist()
                compose.onNodeWithText("Ниже ·", substring = true).assertDoesNotExist()
                runBlocking {
                    WifiApi(application).use { api ->
                        val rejection = runCatching {
                            sendQueueCommand(api, settings, checkNotNull(vault.session()), command)
                        }.exceptionOrNull() as ApiRejected
                        assertEquals(403, rejection.status)
                    }
                }
            } finally {
                watchdog.cancel()
                wifi(true)
            }
        }
    }

    @Test fun delayedResultCannotRestoreAnAssignmentAfterChangingSession() {
        fixture()
        val waiting = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val finished = CompletableDeferred<Unit>()
        val workshops = listOf(QueueWorkshop("a", "Участок А"))
        val hold = AtomicBoolean(false)
        val network = MutableStateFlow(0L)
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                activity.setContent {
                    var first by remember { mutableStateOf(true) }
                    Column {
                        Button(onClick = { first = false }) { Text("Сменить тестовую сессию") }
                        val current = first
                        key(current) {
                            WorkshopQueueScreen(Profile(if (current) "А" else "Б", "operator", emptyList()), network) {
                                if (current && hold.get()) withContext(NonCancellable) {
                                    waiting.complete(Unit)
                                    release.await()
                                    finished.complete(Unit)
                                }
                                OperatorQueueSnapshot(workshops, "a", listOf(QueueOperation("Выданная стадия", "ПЗ-А", current)))
                            }
                        }
                    }
                }
            }
            try {
                await("Назначено вам")
                hold.set(true)
                compose.onNodeWithText("Обновить очередь").performClick()
                compose.waitUntil(8_000) { waiting.isCompleted }
                await("Загрузка очереди…")
                compose.onNodeWithText("Сменить тестовую сессию").performClick()
                await("Выданная стадия")
                compose.onNodeWithText("Назначено вам").assertDoesNotExist()
                release.complete(Unit)
                compose.waitUntil(8_000) { finished.isCompleted }
                compose.waitForIdle()
                compose.onNodeWithText("Назначено вам").assertDoesNotExist()
            } finally {
                release.complete(Unit)
            }
        }
    }
}
