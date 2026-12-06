package ru.productionmf.v2

import android.app.Application
import android.os.ParcelFileDescriptor
import android.util.Base64
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeNotNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.atomic.AtomicBoolean

@RunWith(AndroidJUnit4::class)
class OperatorQueueTest {
    @get:Rule val compose = createEmptyComposeRule()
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

    private fun type(label: String, value: String) {
        await(label)
        compose.onNodeWithText(label).performScrollTo().performTextInput(value)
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

    @Test fun signedInOperatorsSeeOnlyTheirCurrentWorkshopQueue() {
        val fixture = fixture()
        val origin = fixture.getString("origin")
        val org = fixture.getString("organizationId")
        val password = fixture.getString("password")
        val stage = fixture.getString("stage")
        val vault = Vault(application)
        fun login(account: String) {
            type("Логин", account)
            type("Пароль", password)
            press("Войти")
            press("Очередь участка")
        }
        ActivityScenario.launch(MainActivity::class.java).use {
            try {
                type("HTTPS-адрес", origin)
                type("UUID организации", org)
                press("Подключиться")
                press("Зарегистрировать устройство")
                await("Проверить одобрение")
                val device = checkNotNull(vault.settings()).deviceId
                runBlocking {
                    val office = ServerFlowTest.Office(origin)
                    office.request("/auth/login", JSONObject().put("organizationId", org)
                        .put("login", "queue-chief").put("password", password))
                    office.request("/devices/$device/decision", JSONObject()
                        .put("status", "approved").put("reason", "Synthetic operator queue"))
                }
                press("Проверить одобрение")
                login("queue-a")
                await(stage)
                await("Выдано")
                press("Б · Пусто")
                await("На этот участок пока ничего не выдано.")
                compose.onNodeWithText(stage).assertDoesNotExist()
                press("А · Выдано")
                await(stage)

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
                await("На этот участок пока ничего не выдано.")
                compose.onNodeWithText("А · Выдано").assertDoesNotExist()
                compose.onNodeWithText(stage).assertDoesNotExist()
                runBlocking {
                    val secret = checkNotNull(vault.session())
                    WifiApi(application).use { api ->
                        val rejection = runCatching {
                            api.readArray(origin, "/operations?workshopId=${fixture.getString("source")}", secret)
                        }.exceptionOrNull() as ApiRejected
                        assertEquals(404, rejection.status)
                    }
                }
            } finally {
                wifi(true)
            }
        }
    }

    @Test fun delayedResultCannotReplaceTheSelectedWorkshop() {
        fixture()
        val waiting = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val finished = CompletableDeferred<Unit>()
        val workshops = listOf(QueueWorkshop("a", "Выдано А"), QueueWorkshop("b", "Пусто Б"))
        val hold = AtomicBoolean(false)
        val network = MutableStateFlow(0L)
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                activity.setContent {
                    Column {
                        OperatorQueueScreen(Profile("Тест", "operator", emptyList()), network) { selected ->
                            if (selected == "b") OperatorQueueSnapshot(workshops, "b", emptyList())
                            else {
                                if (hold.get()) withContext(NonCancellable) {
                                    waiting.complete(Unit)
                                    release.await()
                                    finished.complete(Unit)
                                }
                                OperatorQueueSnapshot(workshops, "a", listOf(QueueOperation("Выдача А", "ПЗ-А")))
                            }
                        }
                    }
                }
            }
            try {
                await("Выдача А")
                hold.set(true)
                compose.onNodeWithText("Обновить очередь").performClick()
                compose.waitUntil(8_000) { waiting.isCompleted }
                await("Загрузка очереди…")
                compose.onNodeWithText("Пусто Б").performClick()
                await("На этот участок пока ничего не выдано.")
                compose.onNodeWithText("Выдача А").assertDoesNotExist()
                release.complete(Unit)
                compose.waitUntil(8_000) { finished.isCompleted }
                compose.waitForIdle()
                compose.onNodeWithText("Выдача А").assertDoesNotExist()
            } finally {
                release.complete(Unit)
            }
        }
    }
}
