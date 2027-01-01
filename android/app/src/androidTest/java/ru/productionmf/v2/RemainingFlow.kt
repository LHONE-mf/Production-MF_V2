package ru.productionmf.v2

import android.app.Application
import android.os.Bundle
import android.os.Process
import android.util.Base64
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID

internal fun QueueDeviceUi.checkRemaining(
    app: Application, fixture: JSONObject, phase: String, switchTo: (String) -> Unit,
    submit: suspend (String, SubmissionView?) -> SubmissionView, leaveQueue: () -> Unit,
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
    // The proxy spans both organizations. The first confirms A once and B twice.
    val priorPosts = 3
    val draws = probe().getJSONArray("consumption")
    val draw = draws.let { rows ->
        (rows.length() - 1 downTo 0).map { rows.getJSONObject(it) }
            .first { it.getInt("status") == 201 }
    }
    val receipt = JSONObject(draw.getString("receipt"))
    assertEquals(operation, receipt.getString("operationId"))
    if (phase == "qc" || phase == "replayQc") {
        if (phase == "qc") {
            await("Главный экран")
            assertMissing("Производственный контроль")
            switchTo("queue-qa")
        }
        press("Производственный контроль")
        if (phase == "qc") {
            awaitContaining("Партия master-1")
            awaitContaining("QC-17 · max 1.3000 Па·с")
            awaitContaining("Факт 1.3500 Па·с · Не соответствует")
            awaitContaining("Автор $author")
            type("Основание решения", "QC-17 max")
            press("Отклонить")
            assertEquals(0, probe().getJSONArray("qc").length())
            press("Подтвердить решение")
            await("Нет квитанции ОТК. Проверьте Wi-Fi и сеанс.")
            await("Повторить исходное решение")
            assertEquals(1, probe().getJSONArray("qc").length())
        } else {
            press("Повторить исходное решение")
            awaitContaining("Решение подтверждено сервером")
            val attempts = probe().getJSONArray("qc").objects()
            assertEquals(2, attempts.size)
            for (field in listOf("key", "body")) assertEquals(attempts.first().getString(field), attempts.last().getString(field))
            val ack = JSONObject(attempts.last().getString("receipt"))
            assertEquals(JSONObject(attempts.first().getString("receipt")).getString("eventId"), ack.getString("eventId"))
            assertEquals("negative", ack.getString("conclusion"))
            val stock = runBlocking {
                WifiApi(app).use { it.readArray(settings.origin, "/inventory?lotId=" + ack.getString("outputLotId"),
                    checkNotNull(Vault(app).session())).objects().single() }
            }
            assertEquals("production_negative", stock.getString("qualityReason"))
            assertEquals("0", stock.getString("availableQuantity"))
        }
        return
    }
    if (phase == "close" || phase == "replayClose") {
        val stage = fixture.getString("criticalStage")
        press("Очередь участка")
        if (phase == "close") {
            press("На проверку · $stage")
            await("Проверка устарела. Проверьте данные и повторно передайте весь замес.")
            press("Передать весь замес на проверку")
            awaitContaining("Замес передан на проверку. Квитанция")
            press("Закрыть")
            press("На главный экран")
            switchTo("queue-master")
            press("Журнал замеса · $stage")
            awaitContaining("Передача №2")
            awaitContaining("Масса минус закладки")
            await("До допуска ОТК остаток недоступен.")
            press("Место прихода · Android mix")
            type("Номер партии", "master-1")
            type("Код упаковки", "master-pack")
            type("Вид упаковки", "Бак")
            press("Закрыть замес")
            assertEquals(0, probe().getJSONArray("closing").length())
            press("Подтвердить закрытие")
            await("Нет квитанции. Проверьте Wi-Fi и сеанс.")
            await("Повторить исходное закрытие")
            assertEquals(1, probe().getJSONArray("closing").length())
        } else {
            await("Повторить исходное закрытие")
            assertMissing(stage)
            press("Повторить исходное закрытие")
            awaitContaining("Приход подтверждён сервером")
            val attempts = probe().getJSONArray("closing").objects()
            assertEquals(2, attempts.size)
            for (field in listOf("key", "body", "receipt")) {
                if (field == "receipt") {
                    val first = JSONObject(attempts.first().getString(field))
                    val next = JSONObject(attempts.last().getString(field))
                    for (name in first.keys()) assertEquals(first.get(name), next.get(name))
                    assertEquals(fixture.getString("supervisor"), first.getString("authorId"))
                } else assertEquals(attempts.first().getString(field), attempts.last().getString(field))
            }
            press("Обновить очередь")
            await(fixture.getString("stage"))
            assertMissing(stage)
            assertMissing("Повторить исходное закрытие")
        }
        return
    }
    if (phase.startsWith("post:")) {
        val submission = JSONObject(probe().getJSONArray("submission").objects().last().getString("receipt"))
        postAfterSubmission(app, fixture, phase.substringAfter(":"), receipt, submission) { probe() }
        return
    }
    if (phase in listOf("extraDraw", "reconfirm", "newReading")) {
        val latest = receipt.getString("eventId")
        switchTo("queue-master")
        press("Журнал замеса · " + fixture.getString("criticalStage"))
        await("Операция не закрыта")
        press("Обновить измерения")
        val pending = phase == "extraDraw"
        if (pending) await("Подтверждены не все остатки.")
        else awaitContaining("По данным сервера нет пропусков только в трёх группах")
        val status = if (pending) "Остаток не подтверждён" else "Остаток подтверждён"
        await("$status · расход $latest")
        await(if (phase == "newReading") "Замеры изменились." else "Замеры совпадают.")
        await("Расход изменился после передачи.")
        await("Проверка устарела. Оператор должен повторно передать весь замес.")
        val viscosity = if (phase == "newReading") "1.3500" else "1.2500"
        awaitContaining("Вязкость · Проба — $viscosity Па·с\nАвтор $author")
        if (phase == "newReading") {
            for (value in listOf("1.1000", "1.2500", "1.3500")) {
                awaitContaining("Вязкость\nПроба — $value Па·с\nАвтор $author")
            }
        }
        press("Скрыть журнал")
        press("На главный экран")
        switchTo("queue-a")
        return
    }
    if (phase == "preparationJournal") {
        checkPreparationJournal(app, fixture, receipt, switchTo)
        return
    }
    if (phase == "submissionStop") {
        switchTo("queue-a")
        beginSubmission(app, fixture, receipt, switchTo, submit) { probe() }
        assertTrue(probe("/__submission_committed").getBoolean("held"))
        InstrumentationRegistry.getInstrumentation().sendStatus(2, Bundle().apply {
            putInt("submissionPid", Process.myPid())
        })
        await("Нет квитанции. Откройте передачу снова по Wi-Fi.")
        error("The host did not interrupt the application while the response was held")
    }
    if (phase == "submission") {
        val oldPid = checkNotNull(InstrumentationRegistry.getArguments().getString("stoppedPid")).toInt()
        assertTrue(Process.myPid() != oldPid)
        InstrumentationRegistry.getInstrumentation().sendStatus(2, Bundle().apply {
            putInt("recoveryPid", Process.myPid())
        })
        recoverSubmission(app, fixture, receipt, switchTo) { probe() }
        press("На главный экран")
        switchTo("queue-master")
        val journal = "Журнал замеса · " + fixture.getString("criticalStage")
        press(journal)
        await("Замеры совпадают.")
        await("Расход совпадает.")
        await("Передача актуальна на момент чтения.")
        awaitContaining("Масса минус закладки")
        press("Скрыть журнал")
        press("На главный экран")
        switchTo("queue-a")
        assertMissing(journal)
        assertMissing("Расход совпадает.")
        return
    }
    if (phase == "journal") {
        val first = JSONObject(draws.getJSONObject(0).getString("receipt"))
        assertEquals(operation, first.getString("operationId"))
        assertEquals(first.getString("startAuthorizationId"), receipt.getString("startAuthorizationId"))
        assertEquals(1, posts().length())
        checkMasterJournal(app, fixture, receipt, switchTo) { probe() }
        val sent = posts()
        assertEquals(2, sent.length())
        val command = JSONObject(sent.getJSONObject(1).getString("body"))
        assertEquals(receipt.getString("eventId"), command.getString("consumptionEventId"))
        assertEquals(receipt.getString("remainingObserved"), command.getString("actualRemaining"))
        assertFalse(command.getBoolean("remeasured"))
        return
    }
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
        assertEquals(priorPosts + 1, posts().length())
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
        assertEquals(priorPosts + 1, posts().length())
        press(retry)
        await(success)
        await(covered)
        val rows = posts()
        assertEquals(priorPosts + 2, rows.length())
        val first = rows.getJSONObject(priorPosts)
        val repeated = rows.getJSONObject(priorPosts + 1)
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
    val count = if (zero) 0 else priorPosts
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

private fun QueueDeviceUi.postAfterSubmission(
    app: Application, fixture: JSONObject, phase: String, draw: JSONObject, submission: JSONObject, probe: () -> JSONObject,
) {
    val operation = fixture.getString("criticalOperation")
    val stage = fixture.getString("criticalStage")
    val author = fixture.getString("first")
    val vault = Vault(app)
    val settings = checkNotNull(vault.settings())
    val session = checkNotNull(vault.session())
    assertEquals(author, OfflinePermit.restore(settings, checkNotNull(vault.activePermit(session))).author)
    val address = "submission:$operation:" + draw.getString("versionId") + ":" + draw.getString("startAuthorizationId")
    val fields = listOf("operationId", "startAuthorizationId", "versionId", "authorId")
    for (field in fields) assertEquals(submission.getString(field), draw.getString(field))

    val pack = draw.getString("handlingUnitId")
    val amount = "1.374999999999999999"
    val before = probe()
    fun received(group: String): JSONObject {
        val count = before.getJSONArray(group).length()
        val attempts = probe().getJSONArray(group)
        assertEquals(count + 1, attempts.length())
        val sent = attempts.getJSONObject(count)
        assertEquals(201, sent.getInt("status"))
        val receipt = JSONObject(sent.getString("receipt"))
        for (field in fields) assertEquals(submission.getString(field), receipt.getString(field))
        return receipt
    }
    when (phase) {
        "extraDraw" -> {
            press("Очередь участка")
            press("Расход · $stage")
            press("Android mix B · 0.474999999999999999 kg")
            press("Указать часть")
            type("Фактический расход, kg", "0,1")
            type("Остаток в упаковке, kg", amount.replace('.', ','))
            press("Подтвердить отсутствие потерь")
            press("Рассчитать без списания")
            await("Предварительный расчёт. Расход не проведён.")
            await("К списанию 0.1 kg · потери 0")
            await("Расчётный остаток $amount kg")
            await("Останется в резерве 0.374999999999999999 kg")
            assertEquals(before.getJSONArray("consumption").length(), probe().getJSONArray("consumption").length())
            press("Подтвердить расход онлайн")
            await("Расход подтверждён сервером")
            val receipt = received("consumption")
            assertEquals(pack, receipt.getString("handlingUnitId"))
            assertEquals(amount, receipt.getString("remainingObserved"))
            assertFalse(draw.getString("eventId") == receipt.getString("eventId"))
            assertEquals("0.374999999999999999", receipt.getString("reservedRemaining"))
            await("Движение " + receipt.getString("movementId"))
        }
        "reconfirm" -> {
            press("Очередь участка")
            confirmPackage(stage, pack, amount)
            val receipt = received("remaining")
            assertEquals(pack, receipt.getString("handlingUnitId"))
            assertEquals(draw.getString("eventId"), receipt.getString("consumptionEventId"))
            assertEquals(amount, receipt.getString("actualRemaining"))
            assertFalse(receipt.getBoolean("remeasured"))
        }
        "newReading" -> {
            press("Очередь участка")
            recordIndicator(app, fixture, draw, "1.3500", probe, retry = true)
        }
        else -> error(phase)
    }
    assertTrue(session == vault.session())
    val saved = checkNotNull(vault.criticalStart(settings, author, address)).getJSONObject("receipt")
    assertEquals(submission.length(), saved.length())
    for (field in submission.keys()) assertEquals(submission.getString(field), saved.getString(field))
}

private fun QueueDeviceUi.recordIndicator(
    app: Application, fixture: JSONObject, draw: JSONObject, value: String, probe: () -> JSONObject, retry: Boolean = false,
    indicator: MixingIndicator = MixingIndicator.Viscosity, unit: String = "Па·с",
): Instant {
    val operation = fixture.getString("criticalOperation")
    val vault = Vault(app)
    val settings = checkNotNull(vault.settings())
    val session = checkNotNull(vault.session())
    val author = fixture.getString("first")
    assertEquals(author, OfflinePermit.restore(settings, checkNotNull(vault.activePermit(session))).author)
    val count = probe().getJSONArray("measurement").length()
    val open = "Измерение · " + fixture.getString("criticalStage")
    press(open)
    await("Отклонено сервером. Оригиналы сохранены.")
    press("Новое измерение")
    press("Без привязки к показателю")
    press("${indicator.label} · $unit")
    type("Параметр", "Проба")
    if (indicator == MixingIndicator.Viscosity) type("Метод измерения", "QC-17")
    type("Числовое значение", value.replace('.', ','))
    press("Отправить измерение")
    if (retry) {
        await("Нет подтверждения. Откройте измерение снова по Wi-Fi для проверки и повтора.")
        val pending = checkNotNull(vault.criticalStart(settings, author, "measurement:$operation")).getJSONObject("pending")
        val lost = probe().getJSONArray("measurement").getJSONObject(count)
        assertEquals(pending.getString("body"), lost.getString("body"))
        assertEquals(pending.getString("id"), lost.getString("key"))
        press(open)
        await("Вязкость")
        press("Повторить измерение")
    }
    await("Измерение подтверждено сервером")
    val attempts = probe().getJSONArray("measurement")
    assertEquals(count + (if (retry) 2 else 1), attempts.length())
    val sent = attempts.getJSONObject(count)
    if (retry) {
        val replay = attempts.getJSONObject(count + 1)
        for (field in listOf("key", "body", "path", "status")) assertEquals(sent.get(field), replay.get(field))
        val expected = JSONObject(sent.getString("receipt")).put("replayed", true)
        val actual = JSONObject(replay.getString("receipt"))
        assertEquals(expected.length(), actual.length())
        for (field in expected.keys()) assertEquals(expected.get(field), actual.get(field))
    }
    assertEquals("/api/v1/operations/$operation/measurements", sent.getString("path"))
    assertEquals(201, sent.getInt("status"))
    val body = JSONObject(sent.getString("body"))
    val receipt = JSONObject(sent.getString("receipt"))
    val id = UUID.fromString(sent.getString("key")).toString()
    assertEquals(id, body.getString("measurementId"))
    assertEquals(id, receipt.getString("measurementId"))
    assertEquals(operation, receipt.getString("operationId"))
    assertEquals(author, receipt.getString("authorId"))
    assertEquals(author, draw.getString("authorId"))
    for (field in listOf("versionId", "startAuthorizationId")) {
        assertEquals(draw.getString(field), body.getString(field))
        assertEquals(draw.getString(field), receipt.getString(field))
    }
    assertEquals(9, body.length())
    assertEquals(indicator.code, body.getString("mixingIndicator"))
    assertEquals("Проба", body.getString("parameter"))
    assertEquals(unit, body.getString("unit"))
    assertEquals(value, body.getString("value"))
    val sample = body.getJSONObject("sampleContext")
    if (indicator == MixingIndicator.Viscosity) assertEquals("QC-17", sample.getString("method"))
    else assertEquals(0, sample.length())
    assertFalse(receipt.getBoolean("replayed"))
    UUID.fromString(receipt.getString("eventId"))
    Instant.parse(receipt.getString("receivedAt"))
    val time = body.getString("occurredAt")
    assertEquals(time, receipt.getString("occurredAt"))
    await(time)
    assertTrue(session == vault.session())
    assertFalse(checkNotNull(vault.criticalStart(settings, author, "measurement:$operation")).has("pending"))
    press("Закрыть")
    return Instant.parse(time)
}

private fun QueueDeviceUi.confirmPackage(stage: String, pack: String, amount: String) {
    press("Остаток · $stage")
    await("Требует подтверждения · $pack")
    press("$pack\n$amount kg")
    type("Фактический остаток, kg", amount)
    press("Подтвердить остаток")
    await("Остаток подтверждён сервером")
    press("Закрыть")
}

private fun QueueDeviceUi.checkMasterJournal(
    app: Application, fixture: JSONObject, draw: JSONObject, switchTo: (String) -> Unit, probe: () -> JSONObject,
) {
    val author = fixture.getString("first")
    val stage = fixture.getString("criticalStage")
    val pack = draw.getString("handlingUnitId")
    val amount = "1.474999999999999999"
    assertEquals(amount, draw.getString("remainingObserved"))
    switchTo("queue-a")
    val earlier = recordIndicator(app, fixture, draw, "1.1000", probe)
    val later = recordIndicator(app, fixture, draw, "1.2500", probe)
    assertTrue(earlier.isBefore(later))

    fun journal(gaps: String) {
        press("На главный экран")
        switchTo("queue-master")
        press("Журнал замеса · $stage")
        await("Операция не закрыта")
        await(gaps)
        awaitContaining("Вязкость · Проба — 1.2500 Па·с\nАвтор $author")
        awaitContaining("Вязкость\nПроба — 1.1000 Па·с\nАвтор $author")
        awaitContaining("Вязкость\nПроба — 1.2500 Па·с\nАвтор $author")
    }
    val missing = "Не хватает обязательных замеров.\nНет замера массы суспензии."
    journal("$missing\nПодтверждены не все остатки.")
    await("Остаток не подтверждён · расход " + draw.getString("eventId"))
    press("Скрыть журнал")
    press("На главный экран")
    switchTo("queue-a")
    confirmPackage(stage, pack, amount)
    journal(missing)
    await("Остаток подтверждён · расход " + draw.getString("eventId"))
}

private fun QueueDeviceUi.beginSubmission(
    app: Application, fixture: JSONObject, draw: JSONObject, switchTo: (String) -> Unit,
    submit: suspend (String, SubmissionView?) -> SubmissionView, probe: () -> JSONObject,
) {
    val operation = fixture.getString("criticalOperation")
    val author = fixture.getString("first")
    val open = "На проверку · " + fixture.getString("criticalStage")
    fun posts() = probe().getJSONArray("submission")

    val reason = "Запишите обязательные показатели и массу суспензии"
    press(open)
    await("Передать весь замес на проверку")
    assertEquals(0, posts().length())
    press("Передать весь замес на проверку")
    await(reason)
    val rejected = posts().getJSONObject(0)
    assertEquals(409, rejected.getInt("status"))
    assertEquals("invalid_request", JSONObject(rejected.getString("receipt")).getString("code"))
    press(open)
    readSubmissionRejection(rejected)
    press("Закрыть")
    assertEquals(1, posts().length())
    val vault = Vault(app)

    // Viscosity and both package remainders are already confirmed.
    recordIndicator(app, fixture, draw, "1", probe, indicator = MixingIndicator.Density, unit = "г/см³")
    recordIndicator(app, fixture, draw, "1", probe, indicator = MixingIndicator.GrindFineness, unit = "мкм")
    recordIndicator(app, fixture, draw, "1", probe, indicator = MixingIndicator.DrySolidsFraction, unit = "%")

    press("Измерение · " + fixture.getString("criticalStage"))
    press("Новое измерение")
    press("Без привязки к показателю")
    press("Фактическая масса суспензии")
    type("Числовое значение", "1")
    press("Отправить измерение")
    await("Измерение подтверждено сервером")
    press("Закрыть")
    // Reassignment is forbidden after start. Withdraw workshop access with the assignment intact.
    val office = ServerFlowTest.Office(fixture.getString("officeOrigin"))
    val source = fixture.getString("source")
    val empty = fixture.getString("empty")
    val address = "submission:$operation:" + draw.getString("versionId") + ":" + draw.getString("startAuthorizationId")
    val settings = checkNotNull(vault.settings())
    fun history() = checkNotNull(vault.criticalStart(settings, author, address)).toString()
    val original = history()
    fun scope(vararg ids: String) = runBlocking {
        val employee = office.request("/employees/$author",
            JSONObject().put("workshopIds", JSONArray(ids.toList())), method = "PATCH")
        assertEquals(author, employee.getString("employeeId"))
        assertEquals(JSONArray(ids.sorted()).toString(), employee.getJSONArray("workshopIds").toString())
    }
    val opened = runBlocking {
        office.request("/auth/login", JSONObject().put("organizationId", fixture.getString("organizationId"))
            .put("login", "queue-chief").put("password", fixture.getString("password")))
        submit(operation, null)
    }
    assertEquals(draw.getString("startAuthorizationId"), opened.start)
    assertEquals(rejected.getString("key"), opened.rejected.single().key)
    assertNull(opened.pending)
    assertNull(opened.event)
    scope(empty)
    val denial = runBlocking { runCatching { submit(operation, opened) }.exceptionOrNull() } as ApiRejected
    assertEquals(404, denial.status)
    assertEquals("not_found", denial.code)
    assertEquals(1, probe().getInt("submissionPosts"))
    assertTrue(original == history())
    press("На главный экран")
    switchTo("queue-b")
    assertMissing(open)
    assertMissing(reason)
    assertMissing(rejected.getString("key"), substring = true)
    assertNull(vault.criticalStart(settings, fixture.getString("second"), address))
    scope(source, empty)
    press("На главный экран")
    switchTo("queue-a")
    press(open)
    readSubmissionRejection(rejected)
    assertTrue(original == history())
    assertEquals(1, probe().getInt("submissionPosts"))
    press("Закрыть")
    InstrumentationRegistry.getInstrumentation().sendStatus(2, Bundle().apply {
        putString("submissionAccess", "workshop removed: 404, no new POST, isolated history restored")
    })
    press(open)
    await("Передать весь замес на проверку")
    assertEquals(1, posts().length())
    press("Передать весь замес на проверку")
}

private fun QueueDeviceUi.readSubmissionRejection(rejected: JSONObject) {
    await("Отклонённая передача")
    await("Запишите обязательные показатели и массу суспензии")
    press("Показать оригинал")
    await("Ключ команды " + rejected.getString("key"))
    await(rejected.getString("body"))
    press("Скрыть оригинал")
}

private fun QueueDeviceUi.recoverSubmission(
    app: Application, fixture: JSONObject, draw: JSONObject, switchTo: (String) -> Unit, probe: () -> JSONObject,
) {
    val operation = fixture.getString("criticalOperation")
    val origin = fixture.getString("origin")
    val author = fixture.getString("first")
    val path = "/operations/$operation/measurements"
    val open = "На проверку · " + fixture.getString("criticalStage")
    val vault = Vault(app)
    val settings = checkNotNull(vault.settings())
    val session = checkNotNull(vault.session())
    assertEquals(author, OfflinePermit.restore(settings, checkNotNull(vault.activePermit(session))).author)
    val address = "submission:$operation:" + draw.getString("versionId") + ":" + draw.getString("startAuthorizationId")
    val saved = checkNotNull(vault.criticalStart(settings, author, address))
    assertFalse(saved.has("receipt"))
    val pending = saved.getJSONObject("pending")
    val rejected = probe().getJSONArray("submission").getJSONObject(0)
    val key = rejected.getString("key")
    fun posts() = probe().getJSONArray("submission")
    press("Очередь участка")
    press(open)
    await("Повторить исходный запрос")
    readSubmissionRejection(rejected)
    assertEquals(2, probe().getInt("submissionPosts"))
    val sent = posts()
    assertEquals(2, sent.length())
    val first = sent.getJSONObject(1)
    assertTrue(key != first.getString("key"))
    assertEquals(201, first.getInt("status"))
    for (field in listOf("key", "body")) assertTrue(first.getString(field) == pending.getString(field))
    val signed = JSONObject(pending.getString("body")).getString("signedOriginal")
    val hash = MessageDigest.getInstance("SHA-256").digest(signed.toByteArray())
    assertEquals(InstrumentationRegistry.getArguments().getString("signedHash"), Base64.encodeToString(hash, Base64.NO_WRAP))
    val event = JSONObject(signed)
    assertTrue(event.getString("deviceSignature").isNotBlank())
    assertEquals(settings.deviceId, event.getString("deviceId"))
    assertEquals(author, event.getString("authorId"))
    assertEquals(pending.getString("key"), event.getString("eventId"))
    val receipt = JSONObject(first.getString("receipt"))
    assertEquals(event.getString("eventId"), receipt.getString("eventId"))
    assertEquals(author, receipt.getString("authorId"))
    for (field in listOf("operationId", "startAuthorizationId", "versionId")) {
        assertEquals(draw.getString(field), receipt.getString(field))
    }
    // The operator journal is read from the restored server. The proxy retained the original POSTs.
    val originals = probe().getJSONArray("measurement").objects()
        .filter { it.getInt("status") == 201 && it.getString("path") == "/api/v1$path" }
        .map { JSONObject(it.getString("body")) }.associateBy { it.getString("measurementId") }
    assertEquals(8, originals.size)
    val journal = runBlocking {
        WifiApi(app).use { it.request(origin, path, token = session) }
    }
    for (field in listOf("operationId", "startAuthorizationId", "versionId")) {
        assertEquals(receipt.getString(field), journal.getString(field))
    }
    assertFalse(journal.has("consumptionReview"))
    assertFalse(journal.has("submissionReview"))
    val readings = journal.getJSONArray("measurements").objects()
    assertEquals(originals.size, readings.size)
    assertEquals(originals.keys, readings.map { it.getString("measurementId") }.toSet())
    for (reading in readings) {
        val input = originals.getValue(reading.getString("measurementId"))
        assertEquals(author, reading.getString("authorId"))
        for (field in listOf("parameter", "unit", "value", "mixingIndicator", "measurementPurpose")) {
            assertEquals(input.opt(field), reading.opt(field))
        }
    }
    assertEquals(2, probe().getInt("submissionPosts"))
    val message = "Замес передан на проверку. Квитанция " + receipt.getString("eventId")
    press("Повторить исходный запрос")
    await("Нет квитанции. Откройте передачу снова по Wi-Fi.")
    // A failed preflight produces the same UI message as a dropped POST response.
    val lost = probe()
    val trace = lost.getJSONArray("recoveryTrace")
    assertEquals(trace.toString(), 3, lost.getInt("submissionPosts"))
    assertEquals(3, lost.getJSONArray("submission").length())
    assertTrue(trace.toString(), (0 until trace.length()).any { trace.getString(it) == "drop 201" })
    InstrumentationRegistry.getInstrumentation().sendStatus(2, Bundle().apply {
        putString("submissionRecovery", trace.toString())
    })
    assertTrue(session == vault.session())
    assertEquals(author, OfflinePermit.restore(settings, checkNotNull(vault.activePermit(session))).author)
    val retained = checkNotNull(vault.criticalStart(settings, author, address))
    assertFalse(retained.has("receipt"))
    for (field in listOf("key", "body")) {
        assertTrue(pending.getString(field) == retained.getJSONObject("pending").getString(field))
    }
    press("На главный экран")
    switchTo("queue-b")
    assertMissing(open)
    assertMissing("Повторить исходный запрос")
    assertMissing(pending.getString("key"), substring = true)
    assertNull(vault.criticalStart(settings, fixture.getString("second"), address))
    press("На главный экран")
    switchTo("queue-a")
    press(open)
    await("Повторить исходный запрос")
    assertEquals(3, probe().getInt("submissionPosts"))
    press("Повторить исходный запрос")
    await("Квитанция относится к другой передаче. Откройте передачу снова по Wi-Fi.")
    assertTrue(saved.toString() == vault.criticalStart(settings, author, address).toString())
    press(open)
    await("Повторить исходный запрос")
    press("Повторить исходный запрос")
    await(message)
    val confirmed = checkNotNull(vault.criticalStart(settings, author, address))
    assertFalse(confirmed.has("pending"))
    assertTrue(pending.toString() == confirmed.getJSONObject("original").toString())
    assertEquals(receipt.getString("eventId"), confirmed.getJSONObject("receipt").getString("eventId"))
    press("Закрыть")
    press(open)
    await(message)
    readSubmissionRejection(rejected)
    press("Закрыть")
    val attempts = posts()
    assertEquals(5, probe().getInt("submissionPosts"))
    assertEquals(5, attempts.length())
    for (index in 2..4) {
        val retry = attempts.getJSONObject(index)
        assertEquals(201, retry.getInt("status"))
        for (field in listOf("path", "key", "body")) assertTrue(first.getString(field) == retry.getString(field))
        val replay = JSONObject(retry.getString("receipt"))
        assertEquals(receipt.length(), replay.length())
        for (field in receipt.keys()) assertEquals(receipt.getString(field), replay.getString(field))
    }
    runBlocking {
        WifiApi(app).use { api ->
            assertEquals("Операция не закрыта", api.request(origin, path, token = checkNotNull(vault.session())).getString("operationStatus"))
        }
    }
}


private fun preparationProbe(app: Application, fixture: JSONObject) = runBlocking {
    WifiApi(app).use { it.request(fixture.getString("origin"), "/__queue_probe") }
}

private fun preparationPosts(app: Application, fixture: JSONObject) =
    preparationProbe(app, fixture).getJSONArray("preparation")

private fun QueueDeviceUi.fillPreparation(pack: String, crew: Boolean, drying: String? = null) {
    press("Упаковки: $pack")
    fun enter(label: String, value: String) {
        type(label, value)
        // ACTION_SET_TEXT alone does not confirm the value is rendered.
        awaitContaining(value)
    }
    enter("До первого шага, kg", if (crew) "9,000" else "18,000")
    enter("После последнего шага, kg", if (crew) "8.00" else "16.00")
    enter("Тип обработки · 1", "Просеивание")
    enter("Режим · 1 (можно заполнить позже)", "Сито 1 мм")
    press("Добавить шаг")
    enter("Тип обработки · 2", "Сушка")
    if (drying != null) enter("Режим · 2 (можно заполнить позже)", drying)
}

private fun QueueDeviceUi.enterDryingMode() {
    press("Дополнить режим · 2. Сушка")
    type("Фактический режим", "42 °C")
    awaitContaining("42 °C")
}

internal fun QueueDeviceUi.checkPreparationPreflight(app: Application, fixture: JSONObject, switchTo: (String) -> Unit) {
    val operation = fixture.getString("criticalOperation")
    val open = "Подготовка · " + fixture.getString("criticalStage")
    val retry = "Повторить запись подготовки"
    val vault = Vault(app)
    val settings = checkNotNull(vault.settings())
    fun get(path: String, token: String? = null) = runBlocking {
        WifiApi(app).use { it.request(fixture.getString("origin"), path, token = token) }
    }
    fun trace() = get("/__queue_probe").getJSONArray("preflight").let { events ->
        (0 until events.length()).map(events::getString)
    }
    val path = "/operations/$operation/mixing-preparations"
    val crew = fixture.has("itemB")
    press(open)
    fillPreparation("Android mix", crew)
    val context = get(path, checkNotNull(vault.session()))
    val address = "preparation:$operation:" + context.getString("versionId") + ":" + context.getString("startAuthorizationId")
    fun stored() = checkNotNull(vault.criticalStart(settings, fixture.getString("first"), address))
    get("/__preparation_preflight")
    press("Записать наблюдение онлайн")
    await("Проверка подготовки временно недоступна")
    assertFalse(stored().has("confirmed"))
    val pending = stored().getJSONObject("pending")
    val input = JSONObject(pending.getString("body"))
    assertEquals(if (crew) "9.000" else "18.000", input.getString("massBefore"))
    assertEquals(if (crew) "8.00" else "16.00", input.getString("massAfter"))
    assertEquals(fixture.getString("item"), input.getString("itemId"))
    assertEquals("kg", input.getString("unit"))
    val steps = input.getJSONArray("steps").objects()
    assertEquals(listOf("Просеивание", "Сушка"), steps.map { it.getString("type") })
    assertEquals("Сито 1 мм", steps.first().getString("mode"))
    assertFalse(steps.last().has("mode"))
    Instant.parse(input.getString("occurredAt"))
    assertEquals(listOf("batch 503"), trace())
    press("На главный экран")
    switchTo("queue-b")
    if (crew) {
        press(open)
        await("Упаковки: Android mix")
    } else assertMissing(open)
    assertMissing(retry)
    assertMissing("Сито 1 мм", substring = true)
    assertNull(vault.criticalStart(settings, fixture.getString("second"), address))
    if (crew) {
        fillPreparation("Android mix", true)
        press("Записать наблюдение онлайн")
        val second = fixture.getString("second")
        try {
            awaitContaining("Квитанция подготовки ")
        } catch (missing: AssertionError) {
            val state = vault.criticalStart(settings, second, address)
            val statuses = preparationPosts(app, fixture).objects()
                .filter { it.getString("path") == "/api/v1$path" }.map { it.getInt("status") }
            throw AssertionError("Preparation conflict: ${trace()}, POST=$statuses, " +
                "pending=${state?.has("pending")}, confirmed=${state?.optJSONArray("confirmed")?.length()}", missing)
        }
        val record = checkNotNull(vault.criticalStart(settings, second, address))
        assertFalse(record.has("pending"))
        val receipt = record.getJSONArray("confirmed").objects().single().getJSONObject("receipt")
        assertEquals(second, receipt.getString("authorId"))
        assertEquals(fixture.getString("item"), receipt.getString("itemId"))
        val posted = preparationPosts(app, fixture).objects().single { it.getString("path") == "/api/v1$path" }
        assertEquals(201, posted.getInt("status"))
        assertEquals(receipt.getString("eventId"), JSONObject(posted.getString("receipt")).getString("eventId"))
        press("Закрыть")
    }
    press("На главный экран")
    switchTo("queue-a")
    press(open)
    await("Сохранено на устройстве. Проверка не завершена, запись не отправлена.")
    press("Показать исходную запись")
    await(pending.getString("body"))
    press("Скрыть исходную запись")
    if (crew) {
        val before = trace()
        assertEquals(1, before.count { it == "POST" })
        press(retry)
        val reason = "Наблюдение по компоненту уже записано. Исходная команда не отправлена."
        await(reason)
        assertEquals(before + listOf("batch 200", "inputs 200"), trace())
        assertFalse(stored().has("pending"))
        assertFalse(stored().has("confirmed"))
        assertMissing("Упаковки: Android mix")
        fillPreparation("Android mix B", true)
        press("Записать наблюдение онлайн")
        awaitContaining("Квитанция подготовки ")
        press("Закрыть")
        press(open)
        await(reason)
        press("Показать оригинал")
        await("Ключ команды " + pending.getString("key"))
        await(pending.getString("body"))
        val history = stored().getJSONArray("rejected").objects().single()
        for (field in listOf("key", "body")) assertEquals(pending.getString(field), history.getString(field))
        assertEquals(reason, history.getString("reason"))
        assertEquals(2, trace().count { it == "POST" })
        val sent = preparationPosts(app, fixture).objects().filter { it.getString("path") == "/api/v1$path" }
        assertEquals(2, sent.size)
        val receipts = sent.map {
            assertEquals(201, it.getInt("status"))
            assertFalse(it.getString("key") == pending.getString("key"))
            JSONObject(it.getString("receipt"))
        }
        assertEquals(listOf("second", "first").map(fixture::getString), receipts.map { it.getString("authorId") })
        assertEquals(listOf("item", "itemB").map(fixture::getString), receipts.map { it.getString("itemId") })
        return
    }
    assertEquals(listOf("batch 503", "batch 200"), trace())
    press(retry)
    awaitContaining("Квитанция подготовки ")
    assertEquals(listOf("batch 503", "batch 200", "batch 200", "inputs 200", "POST"), trace())
    val sent = preparationPosts(app, fixture).objects().single { it.getString("path") == "/api/v1$path" }
    assertEquals(201, sent.getInt("status"))
    val receipt = JSONObject(sent.getString("receipt"))
    assertEquals(fixture.getString("first"), receipt.getString("authorId"))
    val saved = stored()
    assertFalse(saved.has("pending"))
    val confirmed = saved.getJSONArray("confirmed").objects().single()
    for (field in listOf("key", "body")) {
        assertEquals(pending.getString(field), sent.getString(field))
        assertEquals(pending.getString(field), confirmed.getString(field))
    }
    assertEquals(receipt.getString("eventId"), confirmed.getJSONObject("receipt").getString("eventId"))

    press("Закрыть")
    press(open)
    enterDryingMode()
    get("/__preparation_preflight")
    press("Сохранить режим онлайн")
    await("Проверка подготовки временно недоступна")
    assertEquals(listOf("batch 503"), trace())
    val addition = stored().getJSONObject("pending")
    val body = JSONObject(addition.getString("body"))
    assertEquals(receipt.getString("eventId"), body.getString("observationEventId"))
    assertEquals(2, body.getInt("stepNumber"))
    assertEquals("42 °C", body.getString("mode"))
    press(open)
    press(retry)
    await("Квитанция подготовки " + receipt.getString("eventId"))
    val applied = stored().getJSONArray("confirmed").objects().last()
    val requests = preparationPosts(app, fixture).objects().filter { it.getString("path") == "/api/v1$path" }
    assertEquals(2, requests.size)
    for (field in listOf("key", "body")) {
        assertEquals(addition.getString(field), requests.last().getString(field))
        assertEquals(addition.getString(field), applied.getString(field))
    }
    await("Квитанция подготовки " + applied.getJSONObject("receipt").getString("eventId"))
    press("Закрыть")
    press("На главный экран")
    switchTo("queue-master")
    val author = fixture.getString("first")
    verifyPreparationDisplay(fixture, receipt.getString("startAuthorizationId"), receipt.getString("versionId"),
        input.getString("itemId"), author, input.getString("occurredAt"), "Режим не указан")
    await("Дополнение шага 2 · 42 °C")
    await("Внёс $author · ${body.getString("occurredAt")}")
}

internal fun QueueDeviceUi.checkPreparationInput(app: Application, fixture: JSONObject, switchTo: (String) -> Unit) {
    val open = "Подготовка · " + fixture.getString("criticalStage")
    val retry = "Повторить запись подготовки"
    press(open)
    fillPreparation("Android mix", false)
    assertEquals(0, preparationPosts(app, fixture).length())
    press("Записать наблюдение онлайн")
    await("Нет квитанции подготовки. Откройте подготовку снова по Wi-Fi.")
    val probe = preparationProbe(app, fixture)
    assertEquals("Preparation POSTs received by HTTPS proxy", 1, probe.getInt("preparationPostsReceived"))
    val attempts = probe.getJSONArray("preparation")
    assertEquals("Preparation responses received from server", 1, attempts.length())
    val first = attempts.getJSONObject(0)
    assertEquals(201, first.getInt("status"))
    val receipt = JSONObject(first.getString("receipt"))
    val label = "Квитанция подготовки " + receipt.getString("eventId")
    val operation = fixture.getString("criticalOperation")
    val address = "preparation:$operation:" + receipt.getString("versionId") + ":" + receipt.getString("startAuthorizationId")
    val vault = Vault(app)
    val settings = checkNotNull(vault.settings())
    fun stored() = checkNotNull(vault.criticalStart(settings, fixture.getString("first"), address))
    val original = stored().getJSONObject("pending")
    for (field in listOf("key", "body")) assertEquals(first.getString(field), original.getString(field))
    assertNull(vault.criticalStart(settings, fixture.getString("second"), address))
    // Renew the author's session. Keep the second operator's first sync after the T09 restore.
    press("На главный экран")
    switchTo("queue-a")
    press(open)
    await(retry)
    assertMissing(label)
    assertEquals(1, preparationPosts(app, fixture).length())
    press(retry)
    await(label)
    press("Закрыть")
    press(open)
    await(label)
    assertMissing(retry)
    assertMissing("Упаковки: Android mix")
    val posts = preparationPosts(app, fixture)
    assertEquals(2, posts.length())
    val saved = stored()
    assertFalse(saved.has("pending"))
    val confirmed = saved.getJSONArray("confirmed").objects().single()
    for (field in listOf("key", "body")) assertEquals(original.getString(field), confirmed.getString(field))
    assertEquals(receipt.getString("eventId"), confirmed.getJSONObject("receipt").getString("eventId"))
    val replay = posts.getJSONObject(1)
    assertEquals(201, replay.getInt("status"))
    for (field in listOf("key", "body", "path")) assertEquals(first.getString(field), replay.getString(field))
    val recovered = JSONObject(replay.getString("receipt"))
    assertEquals(receipt.length(), recovered.length())
    receipt.keys().forEach { assertEquals(receipt.get(it), recovered.get(it)) }

    // This same author must have both receipts in Vault before the host takes the backup.
    enterDryingMode()
    press("Сохранить режим онлайн")
    await(label)
    val requests = preparationPosts(app, fixture)
    assertEquals(3, requests.length())
    val mode = requests.getJSONObject(2)
    assertEquals(201, mode.getInt("status"))
    val addition = JSONObject(mode.getString("receipt"))
    await("Квитанция подготовки " + addition.getString("eventId"))
    assertFalse(mode.getString("key") == first.getString("key"))
    checkModeCommand(stored(), mode, receipt)
}

internal fun QueueDeviceUi.checkPreparationIsolation(app: Application, fixture: JSONObject) {
    val operation = fixture.getString("criticalOperation")
    val vault = Vault(app)
    val posts = preparationPosts(app, fixture)
    assertEquals(3, posts.length())
    val addition = JSONObject(posts.getJSONObject(2).getString("receipt"))
    assertMissing("Квитанция подготовки " + addition.getString("eventId"))
    val receipt = JSONObject(posts.getJSONObject(0).getString("receipt"))
    val address = "preparation:$operation:" + receipt.getString("versionId") + ":" + receipt.getString("startAuthorizationId")
    assertMissing("Подготовка · " + fixture.getString("criticalStage"))
    assertMissing("Повторить запись подготовки")
    assertMissing("Квитанция подготовки " + receipt.getString("eventId"))
    assertNull(vault.criticalStart(checkNotNull(vault.settings()), fixture.getString("second"), address))
    runBlocking {
        WifiApi(app).use { api ->
            try {
                api.request(fixture.getString("origin"), "/operations/$operation/mixing-preparations",
                    token = checkNotNull(vault.session()))
                error("Unexpected preparation access")
            } catch (failure: ApiRejected) {
                assertEquals(404, failure.status)
            }
        }
    }
}

private fun checkModeCommand(local: JSONObject, sent: JSONObject, source: JSONObject): JSONObject {
    assertFalse(local.has("pending"))
    val entries = local.getJSONArray("confirmed").objects()
    assertEquals(2, entries.size)
    val command = entries.single { it.getString("key") == sent.getString("key") }
    assertEquals(sent.getString("body"), command.getString("body"))
    val body = JSONObject(command.getString("body"))
    val receipt = command.getJSONObject("receipt")
    val expected = JSONObject(sent.getString("receipt"))
    assertEquals(expected.length(), receipt.length())
    expected.keys().forEach { assertEquals(expected.get(it), receipt.get(it)) }
    for (field in listOf("versionId", "startAuthorizationId", "itemId")) {
        assertEquals(source.getString(field), body.getString(field))
        assertEquals(source.getString(field), receipt.getString(field))
    }
    for (value in listOf(body, receipt)) {
        assertEquals(source.getString("eventId"), value.getString("observationEventId"))
        assertEquals(2, value.getInt("stepNumber"))
    }
    assertEquals(source.getString("authorId"), receipt.getString("authorId"))
    assertEquals(source.getString("operationId"), receipt.getString("operationId"))
    assertEquals("42 °C", body.getString("mode"))
    return command
}

private fun replayPreparation(app: Application, origin: String, path: String, sent: JSONObject, receipt: JSONObject) {
    runBlocking {
        WifiApi(app).use { api ->
            val replay = api.request(origin, path, "POST", token = checkNotNull(Vault(app).session()),
                idempotencyKey = sent.getString("key"), rawBody = sent.getString("body"))
            assertEquals(receipt.length(), replay.length())
            receipt.keys().forEach { assertEquals(receipt.get(it), replay.get(it)) }
        }
    }
}

private fun QueueDeviceUi.checkPreparationJournal(
    app: Application, fixture: JSONObject, draw: JSONObject, switchTo: (String) -> Unit,
) {
    val operation = fixture.getString("criticalOperation")
    val start = draw.getString("startAuthorizationId")
    val version = draw.getString("versionId")
    val item = fixture.getString("item")
    val author = fixture.getString("first")
    val posts = preparationPosts(app, fixture)
    assertEquals(3, posts.length())
    val first = posts.getJSONObject(0)
    val input = JSONObject(first.getString("body"))
    val time = input.getString("occurredAt")
    assertFalse(input.getJSONArray("steps").getJSONObject(1).has("mode"))
    val receipt = JSONObject(first.getString("receipt"))
    assertEquals(start, receipt.getString("startAuthorizationId"))
    assertEquals(version, receipt.getString("versionId"))
    assertEquals(author, receipt.getString("authorId"))
    assertEquals(operation, receipt.getString("operationId"))
    assertEquals(item, receipt.getString("itemId"))
    // After restore and both ACKs, replay the author's actual Vault original in the renewed session.
    val vault = Vault(app)
    val address = "preparation:$operation:$version:$start"
    val local = checkNotNull(vault.criticalStart(checkNotNull(vault.settings()), author, address))
    val mode = posts.getJSONObject(2)
    val addition = checkModeCommand(local, mode, receipt)
    val original = local.getJSONArray("confirmed").objects().single { it.getString("key") == first.getString("key") }
    assertEquals(receipt.getString("eventId"), original.getJSONObject("receipt").getString("eventId"))
    val path = "/operations/$operation/mixing-preparations"
    for ((sent, saved) in listOf(first to original, mode to addition)) {
        assertEquals("/api/v1$path", sent.getString("path"))
        for (field in listOf("key", "body")) assertEquals(sent.getString(field), saved.getString(field))
        replayPreparation(app, fixture.getString("origin"), path, saved, JSONObject(sent.getString("receipt")))
    }
    val afterRestore = preparationPosts(app, fixture)
    assertEquals(5, afterRestore.length())
    for ((index, sent) in listOf(first, mode).withIndex()) {
        val replay = afterRestore.getJSONObject(3 + index)
        assertEquals(201, replay.getInt("status"))
        for (field in listOf("key", "body", "path")) assertEquals(sent.getString(field), replay.getString(field))
    }
    switchTo("queue-master")
    verifyPreparationDisplay(fixture, start, version, item, author, time, "Режим не указан")
    await("Дополнение шага 2 · 42 °C")
    await("Внёс $author · " + JSONObject(addition.getString("body")).getString("occurredAt"))
}

private fun QueueDeviceUi.verifyPreparationDisplay(
    fixture: JSONObject, start: String, version: String, item: String, author: String, time: String, drying: String,
) {
    press("Журнал замеса · " + fixture.getString("criticalStage"))
    await("Операция не закрыта")
    await("Запуск $start")
    await("Версия ПЗ $version")
    await("Компонент $item")
    await("Автор $author · $time")
    await("До первого шага: 18.000 kg\nПосле последнего: 16.00 kg")
    await("1. Просеивание · Сито 1 мм\n2. Сушка · $drying")
}

internal fun QueueDeviceUi.checkPreparationPackages(app: Application, fixture: JSONObject, switchTo: (String) -> Unit) {
    val operation = fixture.getString("criticalOperation")
    val path = "/operations/$operation/mixing-preparations"
    val origin = fixture.getString("origin")
    val vault = Vault(app)
    val author = fixture.getString("first")
    val item = fixture.getString("item")
    val drying = "40 °C"
    press("Подготовка · " + fixture.getString("criticalStage"))
    await("Упаковки: Android mix, Android mix B")
    assertMissing("Упаковки: Android mix")
    assertMissing("Упаковки: Android mix B")
    fillPreparation("Android mix, Android mix B", false, drying)
    press("Записать наблюдение онлайн")
    awaitContaining("Квитанция подготовки ")
    fun posts() = preparationPosts(app, fixture).objects().filter { it.getString("path") == "/api/v1$path" }
    val sent = posts().single()
    assertEquals(201, sent.getInt("status"))
    val receipt = JSONObject(sent.getString("receipt"))
    val input = JSONObject(sent.getString("body"))
    val steps = input.getJSONArray("steps").objects()
    assertEquals(listOf("Просеивание", "Сушка"), steps.map { it.getString("type") })
    assertEquals(listOf("Сито 1 мм", drying), steps.map { it.getString("mode") })
    assertEquals(item, input.getString("itemId"))
    assertEquals("18.000", input.getString("massBefore"))
    assertEquals("16.00", input.getString("massAfter"))
    assertEquals("kg", input.getString("unit"))
    replayPreparation(app, origin, path, sent, receipt)
    val attempts = posts()
    assertEquals(listOf(201, 201), attempts.map { it.getInt("status") })
    for (field in listOf("key", "body")) assertEquals(sent.getString(field), attempts.last().getString(field))
    press("Закрыть")
    press("На главный экран")
    switchTo("queue-master")
    val journal = runBlocking {
        WifiApi(app).use { it.request(origin, path, token = checkNotNull(vault.session())) }
    }
    val row = journal.getJSONArray("observations").objects().single()
    assertEquals(receipt.getString("eventId"), row.getString("eventId"))
    assertEquals(author, row.getString("authorId"))
    verifyPreparationDisplay(fixture, input.getString("startAuthorizationId"), input.getString("versionId"),
        item, author, input.getString("occurredAt"), drying)
}
