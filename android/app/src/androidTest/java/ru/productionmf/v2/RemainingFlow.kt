package ru.productionmf.v2

import android.app.Application
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue

internal fun QueueDeviceUi.checkRemaining(
    app: Application, fixture: JSONObject, phase: String, switchTo: (String) -> Unit, leaveQueue: () -> Unit,
) {
    val author = fixture.getString("first")
    val operation = fixture.getString("criticalOperation")
    val open = "Остаток · " + fixture.getString("criticalStage")
    val retry = "Повторить подтверждение"
    val success = "Остаток подтверждён сервером"
    val covered = "Все использованные упаковки подтверждены. Это не разрешение на закрытие."
    val settings = checkNotNull(Vault(app).settings())
    fun probe(path: String = "/__queue_probe") = runBlocking {
        WifiApi(app).use { it.request(fixture.getString("origin"), path) }
    }
    fun posts() = probe().getJSONArray("remaining")
    val draw = probe().getJSONArray("consumption").let { rows ->
        (rows.length() - 1 downTo 0).map { rows.getJSONObject(it) }
            .first { it.getInt("status") == 201 }
    }
    val receipt = JSONObject(draw.getString("receipt"))
    assertEquals(operation, receipt.getString("operationId"))
    val address = "remaining:$operation:" + receipt.getString("versionId") + ":" + receipt.getString("startAuthorizationId")
    fun pending() = checkNotNull(Vault(app).criticalStart(settings, author, address)).getJSONObject("pending")
    press("Очередь участка")
    await(open)
    if (phase == "recover") {
        val original = pending().toString()
        try {
            wifi(false)
            await("Очередь участка доступна при подключении к серверу по Wi-Fi.")
            assertMissing(open)
            assertMissing(retry)
            val failure = runBlocking {
                WifiApi(app).use { api ->
                    runCatching {
                        confirmRemaining(api, Vault(app), settings, checkNotNull(Vault(app).session()), author,
                            operation, RemainingAction.Retry(pending().getString("key")))
                    }.exceptionOrNull()
                }
            }
            assertTrue("Offline retry must stop at Wi-Fi policy", failure is WifiUnavailable)
            assertTrue(original == pending().toString())
        } finally {
            wifi(true)
        }
        awaitTestServer(app, fixture.getString("origin"))
        assertEquals(2, posts().length())
        press("На главный экран")
        switchTo("queue-b")
        assertMissing(open)
        assertMissing(retry)
        assertNull(Vault(app).criticalStart(settings, fixture.getString("second"), address))
        press("На главный экран")
        switchTo("queue-a")
        press(open)
        await(retry)
        await(covered)
        await("Квитанция не получена")
        assertMissing(success)
        assertTrue(original == pending().toString())
        assertEquals(2, posts().length())
        press(retry)
        await(success)
        await(covered)
        val rows = posts()
        assertEquals(3, rows.length())
        val first = rows.getJSONObject(1)
        val repeated = rows.getJSONObject(2)
        assertEquals(201, repeated.getInt("status"))
        for (field in listOf("key", "body", "path")) assertTrue(first.getString(field) == repeated.getString(field))
        val recovered = JSONObject(repeated.getString("receipt"))
        val committed = JSONObject(first.getString("receipt"))
        assertEquals(committed.length(), recovered.length())
        committed.keys().forEach { assertEquals(committed.get(it), recovered.get(it)) }
        await("Квитанция " + committed.getString("eventId"))
        assertFalse(checkNotNull(Vault(app).criticalStart(settings, author, address)).has("pending"))
        return
    }

    val zero = phase == "zero"
    check(zero || phase == "difference")
    val count = if (zero) 0 else 1
    press(open)
    await("Требует подтверждения · " + receipt.getString("handlingUnitId"))
    await("После расхода в этом замесе: " + receipt.getString("remainingObserved") + " kg")
    await("Упаковка " + receipt.getString("handlingUnitId"))
    assertMissing(success)
    type("Фактический остаток, kg", if (zero) "0,0" else "1,999999999999999999")
    if (!zero) {
        await("Значения расходятся. Перемерьте остаток и введите результат.")
        type("После перемера, kg", "0,00")
    }
    assertEquals(count, posts().length())
    press(if (zero) "Подтвердить остаток" else "Подтвердить перемер")
    if (zero) {
        probe("/__remaining_committed")
        try {
            assertTrue(pending().has("key"))
            leaveQueue()
            await("Выйти")
        } finally {
            probe("/__remaining_release")
        }
        press("Очередь участка")
        press(open)
        await("Сохранённые подтверждения этого замеса")
        await(covered)
        assertMissing(retry)
    } else {
        await("Нет квитанции. Откройте остаток снова по Wi-Fi.")
    }
    val post = posts().also { assertEquals(count + 1, it.length()) }.getJSONObject(count)
    assertEquals(201, post.getInt("status"))
    val input = JSONObject(post.getString("body"))
    assertEquals(receipt.getString("eventId"), input.getString("consumptionEventId"))
    for (field in listOf("unit", "versionId", "handlingUnitId")) assertEquals(receipt.getString(field), input.getString(field))
    assertEquals(!zero, input.getBoolean("remeasured"))
    assertEquals(if (zero) "0.0" else "0.00", input.getString("actualRemaining"))
    if (zero) {
        val committed = JSONObject(post.getString("receipt"))
        val label = "Квитанция " + committed.getString("eventId")
        await(label)
        await("0.0 kg")
        val saved = checkNotNull(Vault(app).criticalStart(settings, author, address))
        assertFalse(saved.has("pending"))
        assertNull(Vault(app).criticalStart(settings.copy(instanceId = java.util.UUID.randomUUID().toString()), author, address))
        assertNull(Vault(app).criticalStart(settings, author, address.replace(operation, java.util.UUID.randomUUID().toString())))
        val result = saved.getJSONArray("results").also { assertEquals(1, it.length()) }.getJSONObject(0)
        for (field in listOf("key", "body")) assertTrue(post.getString(field) == result.getString(field))
        val receiptCopy = result.getJSONObject("receipt")
        assertEquals(committed.length(), receiptCopy.length())
        committed.keys().forEach { assertEquals(committed.get(it), receiptCopy.get(it)) }
        press("Закрыть")
        press("На главный экран")
        switchTo("queue-b")
        assertMissing(open)
        assertMissing(label)
        assertNull(Vault(app).criticalStart(settings, fixture.getString("second"), address))
        press("На главный экран")
        switchTo("queue-a")
        press(open)
        await(label)
        assertMissing(retry)
        assertEquals(1, posts().length())
    } else {
        assertMissing(success)
        assertTrue(post.getString("body") == pending().getString("body"))
        assertTrue(post.getString("key") == pending().getString("key"))
    }
}
