package ru.productionmf.v2

import android.app.Application
import android.util.Base64
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeNotNull
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class MixingConsumptionTest {
    @Test fun explicitPostingRecoversOnlyForItsAuthor() {
        val value = InstrumentationRegistry.getArguments().getString("mfConsumptionFixture")
        assumeNotNull(value)
        val fixture = JSONObject(String(Base64.decode(checkNotNull(value), Base64.DEFAULT), Charsets.UTF_8))
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val app = instrumentation.targetContext.applicationContext as Application
        val origin = fixture.getString("origin")
        val settings = checkNotNull(Vault(app).settings())
        val author = fixture.getString("first")
        val operation = fixture.getString("criticalOperation")
        val stage = fixture.getString("criticalStage")
        val address = "consumption:$operation"
        val open = "Расход · $stage"
        val retry = "Повторить расход"
        val success = "Расход подтверждён сервером"
        fun posts() = runBlocking {
            WifiApi(app).use { it.request(origin, "/__queue_probe").getJSONArray("consumption") }
        }
        fun pending() = checkNotNull(Vault(app).criticalStart(settings, author, address)).getJSONObject("pending")
        with(QueueDeviceUi(instrumentation.uiAutomation, app.packageName)) {
            fun switchTo(login: String) {
                press("Выйти")
                await("Вход сотрудника")
                type("Логин", login)
                type("Пароль", fixture.getString("password"))
                press("Войти")
                press("Очередь участка")
                await(stage)
            }
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                // The preceding queue phase left the approved device signed in as the master.
                switchTo("queue-a")
                press(open)
                await("Android mix B · 0.6 kg")
                press("Android mix · 0.4 kg")
                type("Остаток в упаковке, kg", "0,00")
                press("Подтвердить отсутствие потерь")
                press("Рассчитать без списания")
                await("Предварительный расчёт. Расход не проведён.")
                await("Расчётный остаток 0 kg")
                assertEquals(0, posts().length())
                assertNull(Vault(app).criticalStart(settings, author, address))
                press("Подтвердить расход онлайн")
                await("Нет подтверждения. Откройте расход снова по Wi-Fi.")
                assertMissing(success)
                val first = posts().also { assertEquals(1, it.length()) }.getJSONObject(0)
                assertEquals(201, first.getInt("status"))
                val original = pending()
                assertEquals(first.getString("key"), original.getString("key"))
                assertEquals(first.getString("body"), original.getString("body"))
                val body = JSONObject(original.getString("body"))
                assertEquals("0.4", body.getString("quantity"))
                assertEquals("0.00", body.getString("remainingObserved"))
                assertEquals("0", body.getString("lossObserved"))
                val receipt = JSONObject(first.getString("receipt"))
                assertEquals(author, receipt.getString("authorId"))
                assertEquals(operation, receipt.getString("operationId"))
                assertEquals(body.getString("occurredAt"), receipt.getString("occurredAt"))
                scenario.recreate()
                await(open)
                press("На главный экран")
                switchTo("queue-b")
                assertMissing(open)
                assertMissing(retry)
                assertMissing(body.getString("occurredAt"), substring = true)
                assertNull(Vault(app).criticalStart(settings, fixture.getString("second"), address))
                press("На главный экран")
                switchTo("queue-a")
                press(open)
                await(retry)
                assertMissing(success)
                assertEquals(1, posts().length())
                assertEquals(original.toString(), pending().toString())
                press(retry)
                await(success)
                await("Движение ${receipt.getString("movementId")}")
                val second = posts().also { assertEquals(2, it.length()) }.getJSONObject(1)
                assertEquals(201, second.getInt("status"))
                for (field in listOf("key", "body", "path")) assertEquals(first.getString(field), second.getString(field))
                // PostgreSQL jsonb may reorder receipt fields on replay.
                val recovered = JSONObject(second.getString("receipt"))
                assertEquals(receipt.length(), recovered.length())
                receipt.keys().forEach { assertEquals(receipt.getString(it), recovered.getString(it)) }
                assertFalse(checkNotNull(Vault(app).criticalStart(settings, author, address)).has("pending"))
                press("Закрыть")
                press(open)
                await("Android mix B · 0.6 kg")
                assertMissing("Android mix · 0.4 kg")
                assertTrue(posts().length() == 2)
                press("Закрыть")

                // Recover synthetic saved attempts against the real server. One line is spent,
                // the other still has a reserve but its observation predates the start.
                val history = "История отказов · $stage"
                fun saved() = checkNotNull(Vault(app).criticalStart(settings, author, address))
                fun reject(input: JSONObject, summary: String, status: Int, count: Int): String {
                    val vault = Vault(app)
                    val key = UUID.randomUUID().toString()
                    val raw = input.put("physicalActionId", UUID.randomUUID().toString()).toString()
                    val attempt = JSONObject().put("key", key).put("body", raw).put("authorId", author)
                        .put("versionId", input.getString("versionId")).put("summary", summary)
                    vault.saveCriticalStart(settings, checkNotNull(vault.session()), author, address,
                        saved().put("pending", attempt))
                    press(open)
                    press(retry)
                    val reason = if (status == 409) "Проверьте версию ПЗ, резерв, упаковку и единицу материала"
                        else "Проверьте время расхода относительно старта и времени сервера"
                    await(reason)
                    val sent = posts().also { assertEquals(count, it.length()) }.getJSONObject(count - 1)
                    assertEquals(status, sent.getInt("status"))
                    assertEquals(raw, sent.getString("body"))
                    assertEquals(key, sent.getString("key"))
                    assertEquals(reason, JSONObject(sent.getString("receipt")).getString("message"))
                    val state = saved()
                    assertFalse(state.has("pending"))
                    val record = state.getJSONArray("rejected").getJSONObject(count - 3)
                    assertEquals(raw, record.getString("body"))
                    assertEquals(key, record.getString("key"))
                    assertEquals(author, record.getString("authorId"))
                    assertEquals(reason, record.getString("reason"))
                    return reason
                }
                val spentSummary = original.getString("summary")
                val stale = reject(JSONObject(original.getString("body")), spentSummary, 409, 3)
                val adjacent = runBlocking {
                    WifiApi(app).use { api ->
                        api.request(origin, "/operations/$operation/mixing-inputs", token = Vault(app).session())
                            .getJSONArray("sources").getJSONObject(0)
                    }
                }
                val source = ReservedPackage.read(adjacent)
                val time = "2000-01-01T00:00:00Z"
                val early = ConsumptionInput(body.getString("versionId"), source, "1.00").observation()
                    .put("positionId", source.position).put("lotId", source.lot).put("handlingUnitId", source.handlingUnit)
                    .put("occurredAt", time)
                val earlySummary = "Android mix B · партия Android mix\nРасход 0.6 kg\nОстаток 1.00 kg · потери 0\n$time"
                val invalid = reject(early, earlySummary, 400, 4)
                val before = saved().toString()
                fun readHistory() {
                    press(history)
                    await(earlySummary)
                    await(invalid)
                    press("Показать оригинал")
                    await("Ключ команды ${posts().getJSONObject(3).getString("key")}")
                    await(early.toString())
                    press("Скрыть оригинал")
                    await(spentSummary)
                    await(stale)
                    assertMissing(retry)
                    assertMissing(success)
                    press("Закрыть")
                    assertEquals(before, saved().toString())
                    assertEquals(4, posts().length())
                }
                scenario.recreate()
                await(open)
                readHistory()
                press("На главный экран")
                switchTo("queue-b")
                assertMissing(history)
                assertMissing(time, substring = true)
                assertMissing(stale)
                assertMissing(invalid)
                assertNull(Vault(app).criticalStart(settings, fixture.getString("second"), address))
                press("На главный экран")
                switchTo("queue-a")
                readHistory()
                press(open)
                await("Android mix B · 0.6 kg")
                assertMissing(retry)
                assertMissing(invalid)
                assertEquals(4, posts().length())
            }
        }
    }
}
