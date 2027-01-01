package ru.productionmf.v2

import android.app.Application
import android.os.Bundle
import android.util.Base64
import androidx.lifecycle.ViewModelProvider
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeNotNull
import org.junit.Test
import org.junit.runner.RunWith
import java.security.MessageDigest
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class MixingConsumptionTest {
    @Test fun explicitPostingRecoversOnlyForItsAuthor() {
        val mode = InstrumentationRegistry.getArguments().getString("mfPartial")
        val partial = mode == "true"
        val resume = mode == "afterEpoch"
        val preparation = mode == "preparation" || resume
        val quantity = when { preparation -> "16.000"; partial -> "0.125000000000000001"; else -> "0.4" }
        val remaining = when { preparation -> "2.00"; partial -> "1.474999999999999999"; else -> "0.00" }
        val reserved = if (partial) "0.474999999999999999" else "0"
        val value = InstrumentationRegistry.getArguments().getString("mfConsumptionFixture")
        assumeNotNull(value)
        val fixture = JSONObject(String(Base64.decode(checkNotNull(value), Base64.DEFAULT), Charsets.UTF_8))
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val app = instrumentation.targetContext.applicationContext as Application
        val origin = fixture.getString("origin")
        val settings by lazy { checkNotNull(Vault(app).settings()) }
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
        val checkpoint = app.filesDir.resolve("t09-preparation.json")
        val saved = if (resume) JSONObject(checkpoint.readText()) else null
        if (saved != null) {
            // Before launching the Activity, so no UI refresh can race the first sync.
            verifyOriginal(pending(), saved)
            val previous = saved.getString("cursor")
            val updated = syncCursor(app, settings, author, previous)
            check(updated != previous)
            verifyOriginal(pending(), saved)
        }
        with(QueueDeviceUi(instrumentation.uiAutomation, app.packageName)) {
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                lateinit var model: FoundationModel
                scenario.onActivity { model = ViewModelProvider(it)[FoundationModel::class.java] }
                fun ready(page: Page): UiState {
                    val state = runBlocking {
                        withTimeout(40_000) {
                            model.state.first { !it.busy && (it.page == page || it.error != null) }
                        }
                    }
                    assertNull("Переход к $page с экрана ${state.page}", state.error)
                    return state
                }
                fun UiState.queueSummary() =
                    "page=$page busy=$busy profile=${profile != null} supervisor=${profile?.role == "supervisor"} " +
                        "queueRole=${canReadWorkshopQueue(profile?.role)} error=${error != null} syncError=${syncError != null}"

                fun signIn(login: String) {
                    await("Вход сотрудника")
                    type("Логин", login)
                    instrumentation.uiAutomation.waitForIdle(100, 5_000)
                    type("Пароль", fixture.getString("password"))
                    instrumentation.uiAutomation.waitForIdle(100, 5_000)
                    press("Войти")
                    val home = ready(Page.Home).queueSummary()
                    if (login == "queue-qa") return
                    try {
                        press("Очередь участка")
                    } catch (failure: AssertionError) {
                        val failed = model.state.value
                        // Only a fixed category, never log server messages or session data.
                        val sync = when (failed.syncError) {
                            null -> "none"
                            "Подключитесь к доступной сети Wi-Fi" -> "wifi"
                            "Не удалось подтвердить подлинность HTTPS-сервера" -> "tls"
                            "Сервер недоступен по Wi-Fi" -> "io"
                            "Слишком много запросов, повторите позже" -> "rate-limit"
                            "Не удалось завершить действие. Проверьте подключение и защищённое хранилище." -> "generic"
                            else -> "other"
                        }
                        throw AssertionError("${failure.message}. home=[$home] atFailure=[${failed.queueSummary()} sync=$sync]", failure)
                    }
                    if (login == "queue-a" && (mode == "false" || mode == "preparationStart")) {
                        await(stage) { model.queueReady("operator") }
                    } else await(stage)
                    if (login == "queue-master") {
                        instrumentation.sendStatus(2, Bundle().apply {
                            putString("masterQueue", "home=[$home] atStage=[${model.state.value.queueSummary()}]")
                        })
                    }
                }
                fun switchTo(login: String) {
                    press("Выйти")
                    // The form appears before session.logout finishes revoking the old token.
                    ready(Page.Login)
                    signIn(login)
                }
                // Each phase runs in a new instrumentation process, with the previous Vault intact.
                val remainingPhase = InstrumentationRegistry.getArguments().getString("mfRemaining")
                if (remainingPhase != null) {
                    checkRemaining(app, fixture, remainingPhase, ::switchTo, model::workshopSubmission) {
                        scenario.onActivity { model.openHome() }
                        ready(Page.Home)
                    }
                    return@use
                }
                if (mode == "preparationStart") {
                    QueueWindowTrace(scenario).observe("preparation enrollment") {
                        enrollForPreparation(app, fixture) { ready(Page.Device) }
                    }
                    signIn("queue-a")
                    press("Параметры запуска · $stage")
                    await("Партия: 18 kg")
                    press("Проверить допуск онлайн")
                    press("Подтвердить старт онлайн")
                    await("Старт подтверждён")
                    return@use
                }
                if (mode == "preparationPackages") {
                    press("Очередь участка")
                    checkPreparationPackages(app, fixture, ::switchTo)
                    return@use
                }
                if (mode in listOf("preparationInput", "preparationPreflight", "preparationConflict")) {
                    press("Очередь участка")
                    if (mode == "preparationInput") {
                        await(stage) { model.queueReady("operator") }
                        checkPreparationInput(app, fixture, ::switchTo)
                    } else checkPreparationPreflight(app, fixture, ::switchTo)
                    return@use
                }
                val offset = when {
                    saved != null -> {
                        press("Очередь участка")
                        await(open)
                        saved.getInt("offset")
                    }
                    preparation -> {
                        press("Очередь участка")
                        await(open)
                        val before = posts().length()
                        checkRefusals(app, origin, operation)
                        before + 4
                    }
                    partial -> { press("Очередь участка"); 4 }
                    else -> {
                        switchTo("queue-a")
                        val keys = fixture.getJSONObject("inputReceiptKeys")
                        runBlocking {
                            WifiApi(app).use { wifi ->
                                val token = checkNotNull(Vault(app).session())
                                val queue = loadTransferReceipts(wifi, settings, token)
                                assertEquals(2, keys.length())
                                for (id in keys.keys()) {
                                    val sent = queue.transfers.single { it.id == id && it.operationId == operation }
                                    val place = queue.locations.single { it.workshopId == sent.workshopId && it.code == "Android mix" }
                                    assertEquals(place.code, sent.receivedLocation)
                                    val command = TransferReceiptCommand(sent, place, keys.getString(id))
                                    assertEquals("applied", sendTransferReceipt(wifi, settings, token, command))
                                }
                            }
                        }
                        0
                    }
                }
                if (!resume) {
                    press(open)
                    if (preparation) {
                        press("Android mix · 18 kg")
                        press("Указать потери подготовки")
                        type("Фактический расход, kg", "16,000")
                        type("Остаток в упаковке, kg", "2,00")
                        type("Потери подготовки, kg", "2,0")
                        type("Причина потерь", "Просеивание")
                    } else {
                        await("Android mix B · 0.6 kg")
                        if (partial) {
                            press("Android mix B · 0.6 kg")
                            press("Указать часть")
                            type("Фактический расход, kg", quantity.replace('.', ','))
                        } else press("Android mix · 0.4 kg")
                        type("Остаток в упаковке, kg", remaining.replace('.', ','))
                        press("Подтвердить отсутствие потерь")
                    }
                    press("Рассчитать без списания")
                    await("Предварительный расчёт. Расход не проведён.")
                    if (preparation) {
                        await("В замес 16.000 kg")
                        await("Потери подготовки 2.0 kg")
                        await("Причина: Просеивание")
                        await("Указанный остаток 2.00 kg")
                        await("До учёта потерь 4 kg")
                    } else {
                        await("К списанию $quantity kg · потери 0")
                        await("Расчётный остаток ${if (partial) remaining else "0"} kg")
                    }
                    await("Останется в резерве $reserved kg")
                    assertEquals(offset, posts().length())
                    val previous = Vault(app).criticalStart(settings, author, address)
                    if (partial) assertFalse(checkNotNull(previous).has("pending")) else assertNull(previous)
                    press(if (preparation) "Подтвердить расход и потери онлайн" else "Подтвердить расход онлайн")
                    await("Нет подтверждения. Откройте расход снова по Wi-Fi.")
                    assertMissing(success)
                }
                val first = posts().also { assertEquals(offset + 1, it.length()) }.getJSONObject(offset)
                assertEquals(201, first.getInt("status"))
                val original = pending()
                for (field in listOf("key", "body")) {
                    assertTrue("Vault mismatch: $field", first.getString(field) == original.getString(field))
                }
                val body = JSONObject(original.getString("body"))
                assertEquals(quantity, body.getString("quantity"))
                if (preparation) {
                    assertEquals("18", body.getString("expectedReservedRemaining"))
                    assertEquals("Просеивание", body.getString("lossReason"))
                    assertEquals(author, original.getString("authorId"))
                } else if (partial) assertEquals("0.6", body.getString("expectedReservedRemaining"))
                else assertFalse(body.has("expectedReservedRemaining"))
                assertEquals(remaining, body.getString("remainingObserved"))
                assertEquals(if (preparation) "2.0" else "0", body.getString("lossObserved"))
                val receipt = JSONObject(first.getString("receipt"))
                assertEquals(author, receipt.getString("authorId"))
                assertEquals(operation, receipt.getString("operationId"))
                assertEquals(body.getString("occurredAt"), receipt.getString("occurredAt"))
                if (mode == "preparation") {
                    // Keep only digests and the test probe index outside the encrypted Vault.
                    val cursor = syncCursor(app, settings, author)
                    checkpoint.writeText(JSONObject().put("cursor", cursor).put("offset", offset)
                        .put("body", fingerprint(original.getString("body")))
                        .put("original", fingerprint(original.toString())).toString())
                    return@use
                }
                scenario.recreate()
                await(open)
                press("На главный экран")
                switchTo("queue-b")
                assertMissing(open)
                assertMissing(retry)
                assertMissing(body.getString("occurredAt"), substring = true)
                if (preparation) {
                    assertMissing("Просеивание", substring = true)
                    checkPreparationIsolation(app, fixture)
                }
                assertNull(Vault(app).criticalStart(settings, fixture.getString("second"), address))
                press("На главный экран")
                switchTo("queue-a")
                press(open)
                await(retry)
                assertMissing(success)
                assertEquals(offset + 1, posts().length())
                assertTrue(original.toString() == pending().toString())
                if (saved != null) verifyOriginal(pending(), saved)
                press(retry)
                await(success)
                await("Остаток резерва по квитанции $reserved kg")
                await("Движение ${receipt.getString("movementId")}")
                val second = posts().also { assertEquals(offset + 2, it.length()) }.getJSONObject(offset + 1)
                assertEquals(201, second.getInt("status"))
                for (field in listOf("key", "body", "path")) {
                    assertTrue("Replay mismatch: $field", first.getString(field) == second.getString(field))
                }
                // PostgreSQL jsonb may reorder receipt fields on replay.
                val recovered = JSONObject(second.getString("receipt"))
                assertEquals(receipt.length(), recovered.length())
                receipt.keys().forEach { assertEquals(receipt.getString(it), recovered.getString(it)) }
                assertFalse(checkNotNull(Vault(app).criticalStart(settings, author, address)).has("pending"))
                press("Закрыть")
                if (partial) {
                    // A is covered by the earlier zero confirmation. B has just been used.
                    press("Остаток · $stage")
                    await("Требует подтверждения · " + receipt.getString("handlingUnitId"))
                    val covered = JSONObject(posts().getJSONObject(0).getString("receipt"))
                    assertMissing("Требует подтверждения · " + covered.getString("handlingUnitId"))
                    await("Сохранённые подтверждения этого замеса")
                    press("Закрыть")
                }
                if (preparation) {
                    press(open)
                    await("Нет доступного резерва начатого замеса.")
                    assertEquals(offset + 2, posts().length())
                    return@use
                }
                press(open)
                await("Android mix B · ${if (partial) reserved else "0.6"} kg")
                assertMissing("Android mix · 0.4 kg")
                assertTrue(posts().length() == offset + 2)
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
                    val reason = if (partial) "Проверьте текущий остаток строки резерва"
                        else if (status == 409) "Проверьте версию ПЗ, резерв, упаковку и единицу материала"
                        else "Проверьте время расхода относительно старта и времени сервера"
                    await(reason)
                    val sent = posts().also { assertEquals(count, it.length()) }.getJSONObject(count - 1)
                    assertEquals(status, sent.getInt("status"))
                    assertEquals(raw, sent.getString("body"))
                    assertEquals(key, sent.getString("key"))
                    assertEquals(reason, JSONObject(sent.getString("receipt")).getString("message"))
                    val state = saved()
                    assertFalse(state.has("pending"))
                    val records = state.getJSONArray("rejected")
                    assertEquals(if (partial) 3 else count - 2, records.length())
                    val record = records.getJSONObject(records.length() - 1)
                    assertEquals(raw, record.getString("body"))
                    assertEquals(key, record.getString("key"))
                    assertEquals(author, record.getString("authorId"))
                    assertEquals(reason, record.getString("reason"))
                    return reason
                }
                if (partial) {
                    // A distinct action with correct physical observations but the pre-draw reserve.
                    val staleBody = JSONObject(original.getString("body")).put("remainingObserved", "1.349999999999999998")
                    val reason = reject(staleBody, "Прежний резерв 0.6 kg", 409, offset + 3)
                    scenario.recreate()
                    press(history)
                    await(reason)
                    assertMissing(retry)
                    press("Закрыть")
                    press(open)
                    await("Android mix B · $reserved kg")
                    assertMissing(retry)
                    assertEquals(offset + 3, posts().length())
                    press("Закрыть")
                    press("На главный экран")
                    switchTo("queue-master")
                    press("Журнал замеса · $stage")
                    await("Операция не закрыта")
                    await("По каждому компоненту есть запись о расходе. Она может быть частичной.")
                    await("Не хватает обязательных замеров.\nНет замера массы суспензии.\nПодтверждены не все остатки.")
                    for (value in listOf("0.0100", "-2.500")) {
                        awaitContaining("Без привязки к показателю\nПроба — $value test\nАвтор $author")
                    }
                    return@use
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
                val early = checkNotNull(ConsumptionInput.read(body.getString("versionId"), source, "1.00")).observation()
                    .put("positionId", source.position).put("lotId", source.lot).put("handlingUnitId", source.handlingUnit)
                    .put("occurredAt", time)
                val earlySummary = "Android mix B · партия Android mix B\nРасход 0.6 kg\nОстаток 1.00 kg · потери 0\n$time"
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

    private fun verifyOriginal(record: JSONObject, checkpoint: JSONObject) {
        check(fingerprint(record.getString("body")) == checkpoint.getString("body"))
        check(fingerprint(record.toString()) == checkpoint.getString("original"))
    }

    private fun fingerprint(value: String): String = Base64.encodeToString(
        MessageDigest.getInstance("SHA-256").digest(value.toByteArray()), Base64.NO_WRAP)

    private fun syncCursor(app: Application, settings: ServerSettings, author: String,
                           previous: String? = null) = runBlocking {
        val vault = Vault(app)
        val token = checkNotNull(vault.session())
        WifiApi(app).use { api ->
            val sync = DraftSync(app, api, vault, settings, token)
            val permit = checkNotNull(sync.savedPermit())
            check(permit.author == author)
            val store = sync.store(author)
            suspend fun regular() = store.use { checkNotNull(it.drafts().cursor("regular")) }
            if (previous != null) {
                check(fingerprint(regular()) == previous)
                sync.refresh(permit, reconnected = true, discardPermit = { error("Unexpected permit change") },
                    publishAccess = { _, current -> check(current?.author == author) }, localChanged = {})
            }
            val cursor = regular()
            val page = api.request(settings.origin, "/sync/regular?cursor=$cursor", token = token)
            check(page.getString("cursor") == cursor && page.getJSONArray("changes").length() == 0)
            fingerprint(cursor)
        }
    }

    private fun QueueDeviceUi.enrollForPreparation(app: Application, fixture: JSONObject, deviceReady: () -> Unit) {
        val org = fixture.getString("organizationId")
        type("HTTPS-адрес", fixture.getString("origin"))
        type("UUID организации", org)
        press("Подключиться")
        deviceReady()
        press("Зарегистрировать устройство")
        await("Проверить одобрение")
        val device = checkNotNull(Vault(app).settings()).deviceId
        val office = ServerFlowTest.Office(fixture.getString("officeOrigin"))
        runBlocking {
            office.request("/auth/login", JSONObject().put("organizationId", org)
                .put("login", "queue-chief").put("password", fixture.getString("password")))
            office.request("/devices/$device/decision", JSONObject()
                .put("status", "approved").put("reason", "Synthetic preparation"))
            val assignment = JSONObject().put("reason", "Учебная подготовка")
            if (fixture.has("itemB")) {
                assignment.put("employeeIds", JSONArray().put(fixture.getString("first")).put(fixture.getString("second")))
            } else assignment.put("employeeId", fixture.getString("first"))
            office.request("/operations/${fixture.getString("criticalOperation")}/assignment", assignment)
        }
        press("Проверить одобрение")
    }

    private fun checkRefusals(app: Application, origin: String, operation: String) = runBlocking {
        val token = checkNotNull(Vault(app).session())
        val path = "/operations/$operation/mixing-inputs"
        WifiApi(app).use { api ->
            val batch = api.request(origin, path, token = token)
            val line = batch.getJSONArray("sources").getJSONObject(0)
            assertEquals("20", line.getString("physicalQuantity"))
            assertEquals("18", line.getString("reservedRemaining"))
            val input = checkNotNull(ConsumptionInput.read(batch.getString("versionId"),
                ReservedPackage.read(line), "2", "16", "2", "Просеивание"))
            suspend fun reject(field: String, value: String?, code: String) {
                val body = input.confirmation(java.time.Instant.now().toString()).put(field, value)
                try {
                    api.request(origin, "$path/consume", "POST", body, token, UUID.randomUUID().toString())
                    error("Unexpected acceptance of $field")
                } catch (failure: ApiRejected) {
                    assertEquals(409, failure.status)
                    assertEquals(code, failure.code)
                }
            }
            reject("lossReason", null, "invalid_request")
            reject("lossReason", "   ", "invalid_request")
            reject("remainingObserved", "2.000000000000000001", "invalid_request")
            reject("expectedReservedRemaining", "19", "version_stale")
        }
    }
}
