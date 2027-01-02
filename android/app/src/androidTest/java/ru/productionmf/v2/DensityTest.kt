package ru.productionmf.v2

import android.app.Application
import android.os.Bundle
import android.os.Process
import android.util.Base64
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeNotNull
import org.junit.Test
import java.util.UUID

class DensityTest {
    @Test fun recoverProposal() {
        val args = InstrumentationRegistry.getArguments()
        val encoded = args.getString("mfDensity")
        assumeNotNull(encoded)
        val fixture = JSONObject(String(Base64.decode(checkNotNull(encoded), Base64.DEFAULT), Charsets.UTF_8))
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val app = instrumentation.targetContext.applicationContext as Application
        val vault = Vault(app)
        val origin = fixture.getString("origin")
        val author = fixture.getString("author")
        val operation = fixture.getString("operation")
        val value = fixture.getString("value")
        fun attempts() = runBlocking {
            WifiApi(app).use { it.request(origin, "/__queue_probe").getJSONArray("density").objects() }
        }
        with(QueueDeviceUi(instrumentation.uiAutomation, app.packageName)) {
            fun login(id: String) {
                await("Вход сотрудника")
                type("Логин", "receipt-$id")
                type("Пароль", "Synthetic-Transfer-Receipt")
                press("Войти")
                press("Исправить плотность")
            }
            ActivityScenario.launch(MainActivity::class.java).use {
                if (args.getString("mfPhase") == "send") {
                    val org = fixture.getString("org")
                    type("HTTPS-адрес", origin)
                    type("UUID организации", org)
                    press("Подключиться")
                    press("Зарегистрировать устройство")
                    await("Проверить одобрение")
                    val device = checkNotNull(vault.settings()).deviceId
                    runBlocking {
                        val office = ServerFlowTest.Office(fixture.getString("officeOrigin"))
                        office.request("/auth/login", JSONObject().put("organizationId", org)
                            .put("login", "chief").put("password", "Chief-Locally-Set"))
                        office.request("/devices/$device/decision", JSONObject()
                            .put("status", "approved").put("reason", "Synthetic density"))
                    }
                    press("Проверить одобрение")
                    login(author)
                    await("Исходная плотность 1.01 г/см³")
                    type("Новая плотность, г/см³", value)
                    type("Причина исправления", "Ошибка переноса")
                    press("Проверить предложение")
                    awaitContaining("1.01 → $value")
                    press("Отмена")
                    assertTrue(attempts().isEmpty())
                    press("Проверить предложение")
                    press("Отправить предложение")
                    awaitContaining("Нет подтверждения.")
                    assertEquals(201, attempts().single().getInt("status"))
                    instrumentation.sendStatus(2, Bundle().apply { putInt("densityPid", Process.myPid()) })
                    Thread.sleep(30_000)
                    error("Host did not stop the original process")
                }
                assertNotEquals(args.getString("mfStopped"), Process.myPid().toString())
                val settings = checkNotNull(vault.settings())
                val record = checkNotNull(vault.criticalStart(settings, author, "density"))
                    .getJSONObject("pending").getJSONObject(operation)
                val other = fixture.getString("other")
                assertNull(vault.criticalStart(settings, other, "density"))
                assertNull(vault.criticalStart(settings.copy(deviceId = UUID.randomUUID().toString()), author, "density"))
                assertNull(vault.criticalStart(settings.copy(environment = "production"), author, "density"))
                press("Выйти")
                login(other)
                await("Нет доступных замеров")
                assertMissing("Повторить исходное предложение", "Ошибка переноса", substring = true)
                press("На главный экран")
                press("Выйти")
                login(author)
                awaitContaining("1.01 → $value")
                assertEquals(1, attempts().size)
                press("Повторить исходное предложение")
                awaitContaining("Предложение принято сервером")
                val journal = checkNotNull(vault.criticalStart(settings, author, "density"))
                assertFalse(journal.getJSONObject("pending").has(operation))
                val key = record.getString("key")
                val saved = journal.getJSONObject(key)
                val posts = attempts()
                assertEquals(2, posts.size)
                for (post in posts) {
                    assertEquals(201, post.getInt("status"))
                    assertEquals(key, post.getString("key"))
                    assertEquals(record.getString("body"), post.getString("body"))
                    assertEquals(saved.getJSONObject("receipt").getString("eventId"),
                        JSONObject(post.getString("receipt")).getString("eventId"))
                }
                assertEquals(record.getString("body"), saved.getString("body"))
            }
        }
    }
}
