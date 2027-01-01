package ru.productionmf.v2

import android.app.Application
import android.util.Base64
import androidx.lifecycle.ViewModelProvider
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeNotNull
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class OperatorQueueTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val application = instrumentation.targetContext.applicationContext as Application
    private val ui by lazy { QueueDeviceUi(instrumentation.uiAutomation, application.packageName) }

    private fun fixture(): JSONObject {
        val value = InstrumentationRegistry.getArguments().getString("mfOperatorQueueFixture")
        assumeNotNull(value)
        return JSONObject(String(Base64.decode(checkNotNull(value), Base64.DEFAULT), Charsets.UTF_8))
    }

    @Test fun signedInStaffSeeOnlyTheirCurrentWorkshopQueue() {
        val fixture = fixture()
        with(ui) { checkWorkshopQueue(fixture) }
    }

    private fun QueueDeviceUi.checkWorkshopQueue(fixture: JSONObject) {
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
        val criticalStage = fixture.getString("criticalStage")
        val employee = fixture.getString("first")
        fun scope(vararg workshops: String) = runBlocking {
            office.request("/employees/$employee", JSONObject()
                .put("workshopIds", JSONArray(workshops.toList())), method = "PATCH")
        }
        fun login(account: String) {
            await("Вход сотрудника")
            type("Логин", account)
            type("Пароль", password)
            press("Войти")
            press("Очередь участка")
        }
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            val dialogs = QueueWindowTrace(scenario)
            try {
                suspend fun probeCount(field: String): Int =
                    WifiApi(application).use { api ->
                        api.request(origin, "/__queue_probe").getInt(field)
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
                fun requestMaterials(materialAction: String, quantities: List<String>): JSONObject {
                    mark("material request UI")
                    press(materialAction)
                    await("Отправить запрос")
                    assertEquals("Material POSTs before explicit submission", 0, runBlocking { probeCount("materialPostsReceived") })
                    press("Отправить запрос")
                    mark("await committed POST")
                    val committed = awaitReceipt("Запрос материалов", 1, 201).getJSONObject(0)
                    assertEquals(true, committed.getBoolean("waiting"))
                    assertTrue(committed.getString("key").isNotBlank())
                    wifi(false)
                    await("Ожидание актуальной очереди участка…")
                    assertMissing("Повторить отправку")
                    mark("offline back")
                    back()
                    await("На главный экран")
                    assertMissing("Запрос материалов для замеса")
                    wifi(true)
                    awaitTestServer(application, origin)
                    mark("reopen after Wi-Fi")
                    press(materialAction)
                    await("Повторить отправку")
                    awaitReceipt("Запрос материалов", 1, 201)
                    assertEquals("Material POSTs before explicit retry", 1, runBlocking { probeCount("materialPostsReceived") })
                    mark("retry button available, one committed material request")
                    press("Повторить отправку")
                    mark("retry clicked, awaiting second proxy receipt")
                    val accepted = awaitReceipt("Запрос материалов", 2, 201).getJSONObject(1)
                    for (field in listOf("key", "path", "body")) {
                        assertEquals(committed.getString(field), accepted.getString(field))
                    }
                    assertEquals(
                        canonicalOrderPlan(JSONObject(committed.getString("receipt"))),
                        canonicalOrderPlan(JSONObject(accepted.getString("receipt"))),
                    )
                    assertEquals("Material POSTs after retry", 2, runBlocking { probeCount("materialPostsReceived") })
                    mark("replay matched original, awaiting quantity in dialog")
                    quantities.forEach { await(it) }
                    press("Закрыть")
                    press(materialAction)
                    quantities.forEach { await(it) }
                    assertEquals("Reopening must only read the receipt", 2, runBlocking { probeCount("materialPostsReceived") })
                    mark("quantity visible on replay and reopen")
                    press("Закрыть")
                    return accepted
                }
                runBlocking {
                    office.request("/auth/login", JSONObject().put("organizationId", org)
                        .put("login", "queue-chief").put("password", password))
                }
                if (InstrumentationRegistry.getArguments().getString("mfRequestInputs") == "true") {
                    mark("device setup")
                    type("HTTPS-адрес", origin)
                    type("UUID организации", org)
                    press("Подключиться")
                    press("Зарегистрировать устройство")
                    await("Проверить одобрение")
                    val device = checkNotNull(vault.settings()).deviceId
                    await(device)
                    await("Передайте этот идентификатор начальнику производства для одобрения.")
                    assertMissing("Вход сотрудника")
                    runBlocking {
                        WifiApi(application).use { api ->
                            val rejection = runCatching {
                                api.request(origin, "/devices/$device/challenge", "POST")
                            }.exceptionOrNull() as ApiRejected
                            assertEquals(403, rejection.status)
                            assertEquals("device_not_approved", rejection.code)
                        }
                        check(vault.session() == null)
                        mark("pending device=$device challenge denied")
                        application.filesDir.resolve("pending-device").writeText(device)
                        // The host signals completion only. The app reads the decision over HTTPS.
                        val finished = application.filesDir.resolve("browser-done-$device")
                        kotlinx.coroutines.withTimeout(40_000) {
                            while (!finished.exists()) kotlinx.coroutines.delay(100)
                        }
                        office.request("/operations/${fixture.getString("operation")}/assignment", JSONObject()
                            .put("employeeId", employee).put("reason", "Учебное назначение"))
                    }
                    press("Проверить одобрение")
                    login("queue-master")
                    assertEquals(device, checkNotNull(vault.settings()).deviceId)
                    checkNotNull(vault.session())
                    val items = fixture.getJSONArray("inputItems")
                    val accepted = requestMaterials("Запрос материалов · $criticalStage", listOf(
                        "${items.getString(0)} · 0.4 kg",
                        "${items.getString(1)} · 0.6 kg",
                    ))
                    assertEquals("/api/v1/production-orders/${fixture.getString("initialOrder")}/material-request",
                        accepted.getString("path"))
                    assertEquals(fixture.getString("initialVersion"), JSONObject(accepted.getString("body")).getString("baseVersionId"))
                    press("На главный экран")
                    press("Выйти")
                    await("Вход сотрудника")
                    application.filesDir.resolve("master-request.json").writeText(
                        accepted.put("deviceId", device).toString())
                    return
                }
                // A fresh instrumentation process restores the approved device without a session.
                press("Зарегистрировать устройство")
                val proof = JSONObject(application.filesDir.resolve("master-request.json").readText())
                assertEquals(proof.getString("deviceId"), checkNotNull(vault.settings()).deviceId)
                mark("operator login")
                login("queue-a")
                await(stage)
                await("Выдано")
                await("Назначено вам")
                await("Выданные операции. Выдача не разрешает запуск.")
                assertMissing("Запустить", substring = true)
                press("Б · Пусто")
                await("На этот участок пока ничего не выдано.")
                assertMissing(stage)
                press("А · Выдано")
                await(stage)
                await("Назначено вам")
                val operatorSession = checkNotNull(vault.session())
                val operatorSettings = checkNotNull(vault.settings())
                fun operatorPermit() = vault.activePermit(operatorSession)?.let { OfflinePermit.restore(operatorSettings, it) }
                val initialPermit = checkNotNull(operatorPermit())
                assertEquals(employee, initialPermit.author)
                scope(empty)
                press("Обновить очередь")
                await("Участок больше не закреплён за вами.")
                assertMissing("Назначено вам")
                runBlocking {
                    val secret = checkNotNull(vault.session())
                    WifiApi(application).use { api ->
                        val rejection = runCatching {
                            api.readArray(origin, "/operations/my-assignments?workshopId=$source", secret)
                        }.exceptionOrNull() as ApiRejected
                        assertEquals(404, rejection.status)
                    }
                }
                val inputs = fixture.getJSONArray("inputs")
                fun transferQueue() = runBlocking {
                    WifiApi(application).use { api ->
                        loadTransferReceipts(api, checkNotNull(vault.settings()), checkNotNull(vault.session()), vault)
                    }
                }
                assertTrue(transferQueue().transfers.none { it.operationId == fixture.getString("criticalOperation") })
                val receiptWatch = dialogs.watchReceipts()
                scope(source, empty)
                press("Обновить очередь")
                // The queue GET can show the assignment before critical sync handles both workshop PATCHes.
                // Each changes access_revision once. The original two-site profile looks identical.
                val expectedRevision = initialPermit.scopeRevision + 2
                lateinit var model: FoundationModel
                scenario.onActivity {
                    model = ViewModelProvider(it)[FoundationModel::class.java]
                    model.refresh()
                }
                var earlyLabel = false
                await("Назначено вам") {
                    val permit = operatorPermit()
                    val state = model.state.value
                    val profile = state.profile
                    val ready = permit != null && permit.scopeRevision == expectedRevision &&
                        permit.author == employee && permit.approvalEpoch == initialPermit.approvalEpoch &&
                        permit.time(permitClock(application)) != null && state.page == Page.WorkshopQueue &&
                        profile?.role == "operator" && profile.workshops.toSet() == setOf("А · Выдано", "Б · Пусто") &&
                        state.receiptNetwork == model.queueNetworkChanges.value && state.syncError == null
                    if (!ready) earlyLabel = true
                    ready
                }
                android.util.Log.i("MFQueueWindow", "scope restored revision=$expectedRevision earlyLabel=$earlyLabel")

                val beforeReceipt = transferQueue()
                val room = beforeReceipt.locations.single { it.workshopId == source && it.code == "Android mix" }
                val incoming = beforeReceipt.transfers.filter { it.operationId == fixture.getString("criticalOperation") }
                assertEquals(2, incoming.size)
                assertTrue(incoming.all { it.orderNumber == "3" && it.receivedLocation == null })
                assertTrue(incoming.all { it.target == null })
                val expectedTransfers = incoming.associateBy { it.id }.toMutableMap()
                press("На главный экран")
                press("Приёмка упаковок")
                assertEquals(2, inputs.length())
                repeat(inputs.length()) { index ->
                    val input = inputs.getJSONObject(index)
                    val sent = incoming.single { it.id == input.getString("transferId") }
                    assertEquals(fixture.getString("criticalOperation"), sent.operationId)
                    assertEquals(source, sent.workshopId)
                    assertEquals(input.getString("packageCode"), sent.packageCode)
                    assertEquals(input.getString("quantity") + " kg", sent.amount)
                    assertEquals(null, sent.receivedLocation)
                    val accept = "Принять · ${sent.packageCode}"
                    android.util.Log.i("MFQueueWindow", "input[$index] ${sent.id} dispatch=${sent.eventId} select")
                    press(accept)
                    await("Место фактической приёмки")
                    press("Android mix")
                    await("Выбрано · Android mix")
                    dialogs.checkReturn("input[$index] ${sent.id}", Page.TransferReceipts, close = {
                        press("Подтвердить приёмку упаковки")
                        // The proxy loses the first committed reply. The screen reloads from the server.
                        awaitGone("Место фактической приёмки")
                    }) {
                        await("Принята · Android mix")
                        awaitGone(accept)
                        fun currentTransfers() = transferQueue().transfers.filter { it.operationId == sent.operationId }
                        val current = currentTransfers()
                        assertEquals(2, current.size)
                        val target = checkNotNull(current.single { it.id == sent.id }.target)
                        assertTrue(validUuid(target.position) && validUuid(target.receipt))
                        assertTrue(target.position != input.getString("positionId"))
                        assertTrue(expectedTransfers.values.none {
                            it.target?.position == target.position || it.target?.receipt == target.receipt
                        })
                        // The runner matches both generated IDs to the committed PostgreSQL receipt.
                        instrumentation.sendStatus(2, android.os.Bundle().apply {
                            putString("mfDamageTarget", "${sent.id}|${target.position}|${target.location}|${target.receipt}")
                        })
                        val expectedTarget = DamageTarget(target.position, room.id, target.receipt, "0",
                            input.getString("quantity"), "0", pending = null)
                        expectedTransfers[sent.id] = sent.copy(receivedLocation = "Android mix", target = expectedTarget,
                            availability = "Резерв 0 · доступно ${sent.amount}")
                        assertEquals(expectedTransfers, current.associateBy { it.id })
                        press("Обновить отправки")
                        await("Принята · Android mix")
                        awaitGone(accept)
                        val refreshed = currentTransfers()
                        assertEquals(2, refreshed.size)
                        assertEquals(expectedTransfers, refreshed.associateBy { it.id })
                    }
                }
                receiptWatch.cancel()
                press("На главный экран")
                press("Очередь участка")
                await(stage)

                wifi(false)
                await("Очередь участка доступна при подключении к серверу по Wi-Fi.")
                assertTrue(checkNotNull(operatorPermit()).time(permitClock(application)) != null)
                val offlineStart = runBlocking {
                    WifiApi(application).use { api ->
                        runCatching {
                            criticalStart(api, vault, operatorSettings, operatorSession, employee,
                                fixture.getString("criticalOperation"), StartAction.Check, null)
                        }.exceptionOrNull()
                    }
                }
                assertTrue(offlineStart is WifiUnavailable)
                assertMissing(stage)
                press("На главный экран")
                press("Выйти")
                await("Вход сотрудника")
                assertMissing("Обновить очередь")
                wifi(true)
                awaitTestServer(application, origin)
                login("queue-b")
                await(stage)
                await("Выдано")
                assertMissing("Назначено вам")
                assertMissing("Б · Пусто")
                press("На главный экран")
                press("Выйти")
                mark("master login")
                login("queue-master")
                await(stage)
                assertMissing("Назначено вам")
                assertMissing("Б · Пусто")
                await("Приоритет ПЗ: Высокий")
                assertMissing("Ниже · Учебная стадия high")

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
                    press("Подтвердить перестановку")
                    awaitGone("Подтвердить перестановку")
                }
                val materialAction = "Запрос материалов · $stage"
                val quantity = "${fixture.getString("item")} · 8 kg"
                val accepted = requestMaterials(materialAction, listOf(quantity))

                mark("reorder checks")
                val (before, _) = readQueue()
                assertEquals(listOf("high", "normal", "normal"), before.map { it.getString("priority") })
                press("Ниже · ${before[1].getString("stage")}")
                await("Причина перестановки")
                type("Причина перестановки", "Проверка порядка")
                confirmMove()
                val firstReceipt = awaitReceipt("Проверка порядка", 1).getJSONObject(0)
                assertEquals(true, firstReceipt.getBoolean("waiting"))
                wifi(false)
                await("Очередь участка доступна при подключении к серверу по Wi-Fi.")
                assertMissing("Порядок подтверждён сервером.")
                wifi(true)
                awaitTestServer(application, origin)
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
                type("Причина перестановки", "Запоздалый запрос")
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
                type("Причина перестановки", "Отзыв участка")
                confirmMove()
                mark("workshop revocation")
                val masterWatch = dialogs.watchReceipts()
                awaitReceipt("Отзыв участка", 1)
                wifi(false)
                await("Очередь участка доступна при подключении к серверу по Wi-Fi.")
                wifi(true)
                awaitTestServer(application, origin)
                await("Повторить перестановку")

                val readsBeforeSelection = runBlocking { probeCount("queueReads") }
                press("Выбран участок · А · Выдано")
                runBlocking {
                    kotlinx.coroutines.withTimeout(10_000) {
                        while (probeCount("queueReads") == readsBeforeSelection) kotlinx.coroutines.delay(100)
                    }
                }
                await("Повторить перестановку") { model.queueReady("supervisor") }
                fun masterPermit() = vault.activePermit(masterToken)?.let { OfflinePermit.restore(settings, it) }
                val beforeRevocation = checkNotNull(masterPermit())
                assertEquals(fixture.getString("supervisor"), beforeRevocation.author)
                // A queue GET can finish before critical sync replaces the old permit.
                fun masterReady(change: Long, workshop: String): Boolean {
                    val current = masterPermit() ?: return false
                    return current.author == beforeRevocation.author && current.approvalEpoch == beforeRevocation.approvalEpoch &&
                        current.scopeRevision == beforeRevocation.scopeRevision + change &&
                        current.time(permitClock(application)) != null && model.queueReady("supervisor") &&
                        model.state.value.profile?.workshops == listOf(workshop)
                }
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
                // Request critical sync now, without waiting for the next periodic poll.
                scenario.onActivity { model.refresh() }
                await("Обновить очередь") { masterReady(1, "Б · Пусто") }
                press("Обновить очередь")
                await("Участок больше не закреплён за вами.") { masterReady(1, "Б · Пусто") }
                assertMissing(stage)
                assertMissing("Повторить перестановку")
                assertMissing(materialAction)
                assertMissing(quantity)
                runBlocking {
                    office.request("/employees/${fixture.getString("supervisor")}",
                        JSONObject().put("workshopIds", JSONArray(listOf(source))), method = "PATCH")
                }
                scenario.onActivity { model.refresh() }
                await("Обновить очередь") { masterReady(2, "А · Выдано") }
                press("Обновить очередь")
                await(stage) { masterReady(2, "А · Выдано") }
                masterWatch.cancel()
                assertMissing("Повторить перестановку")
                awaitReceipt("Отзыв участка", 1)

                wifi(false)
                await("Очередь участка доступна при подключении к серверу по Wi-Fi.")
                press("На главный экран")
                press("Выйти")
                await("Вход сотрудника")
                wifi(true)
                awaitTestServer(application, origin)
                mark("operator after offline logout")
                login("queue-a")
                await(stage)
                await("Назначено вам")
                assertMissing("Повторить перестановку")
                assertMissing(materialAction)
                assertMissing(quantity)
                assertMissing("Приоритет ПЗ:", substring = true)
                assertMissing("Ниже ·", substring = true)
                runBlocking {
                    WifiApi(application).use { api ->
                        val rejection = runCatching {
                            sendQueueCommand(api, settings, checkNotNull(vault.session()), command)
                        }.exceptionOrNull() as ApiRejected
                        assertEquals(403, rejection.status)
                        val materialRejection = runCatching {
                            api.request(origin, accepted.getString("path").removePrefix("/api/v1"),
                                token = checkNotNull(vault.session()))
                        }.exceptionOrNull() as ApiRejected
                        assertEquals(403, materialRejection.status)
                    }
                }
                mark("material request and queue assertions passed")
                fun criticalAttempts(kind: String, count: Int): JSONArray = runBlocking {
                    WifiApi(application).use { api ->
                        kotlinx.coroutines.withTimeout(20_000) {
                            var rows: JSONArray
                            do {
                                rows = api.request(origin, "/__queue_probe").getJSONArray(kind)
                                if (rows.length() < count) kotlinx.coroutines.delay(150)
                            } while (rows.length() < count)
                            assertEquals(count, rows.length())
                            rows
                        }
                    }
                }
                fun unpack(row: JSONObject) = JSONObject(row.getString("receipt"))
                val parameters = "Параметры запуска · $criticalStage"
                val freshCheck = "Проверить допуск онлайн"
                val confirmStart = "Подтвердить старт онлайн"
                val recoverReceipt = "Восстановить квитанцию"
                mark("open assigned critical operation")
                press(parameters)
                val context = awaitReceipt("criticalContext", 1).getJSONObject(0)
                assertEquals("/api/v1/operations/${fixture.getString("criticalOperation")}/critical-start", context.getString("path"))
                await("Партия: 1 kg")
                mark("critical parameters displayed")
                press(freshCheck)
                criticalAttempts("criticalCheck", 1)
                mark("first authorization response lost")
                scenario.recreate()
                await(parameters)
                assertMissing(confirmStart)
                press("На главный экран")
                press("Выйти")
                login("queue-b")
                await(criticalStage)
                assertMissing(parameters)
                assertMissing(recoverReceipt)
                criticalAttempts("criticalCheck", 1)
                press("На главный экран")
                press("Выйти")
                login("queue-a")
                press(parameters)
                awaitReceipt("criticalContext", 3)
                await("Партия: 1 kg")
                press(recoverReceipt)
                val checks = criticalAttempts("criticalCheck", 2)
                val initialResponse = unpack(checks.getJSONObject(0))
                val historic = unpack(checks.getJSONObject(1))
                assertEquals(true, historic.getBoolean("replayed"))
                assertEquals(false, historic.has("confirmationToken"))
                assertEquals(checks.getJSONObject(0).getString("key"), checks.getJSONObject(1).getString("key"))
                assertEquals(checks.getJSONObject(0).getString("body"), checks.getJSONObject(1).getString("body"))
                assertMissing(confirmStart)
                press(freshCheck)
                val live = unpack(criticalAttempts("criticalCheck", 3).getJSONObject(2))
                assertEquals(false, live.getBoolean("replayed"))
                assertEquals(initialResponse.getString("startAuthorizationId"), live.getString("startAuthorizationId"))
                assertEquals(initialResponse.getJSONArray("reservationIds").toString(), live.getJSONArray("reservationIds").toString())
                press(confirmStart)
                criticalAttempts("criticalConfirm", 1)
                mark("first confirmation response lost")
                scenario.recreate()
                press(parameters)
                awaitReceipt("criticalContext", 7)
                await("Партия: 1 kg")
                await(recoverReceipt)
                assertMissing(confirmStart)
                press(recoverReceipt)
                await("Подтверждение старта уже зарегистрировано")
                val confirmations = criticalAttempts("criticalConfirm", 2)
                val sent = confirmations.getJSONObject(0)
                val restored = confirmations.getJSONObject(1)
                assertEquals(sent.getString("key"), restored.getString("key"))
                assertEquals(sent.getString("body"), restored.getString("body"))
                assertEquals(unpack(sent).getString("startedAt"), unpack(restored).getString("startedAt"))
                assertEquals(live.getString("startAuthorizationId"), unpack(restored).getString("startAuthorizationId"))
                assertEquals(true, unpack(restored).getBoolean("replayed"))
                assertMissing(confirmStart)
                mark("critical start receipts recovered with the original keys after Activity recreation")
                val measure = "Измерение · $criticalStage"
                val success = "Измерение подтверждено сервером"
                fun enter(value: String) {
                    press(measure)
                    await("Операция не закрыта")
                    type("Параметр", "Проба")
                    type("Числовое значение", value)
                    type("Единица", "test")
                    type("Контекст пробы", "synthetic")
                    press("Отправить измерение")
                }
                val operationId = fixture.getString("criticalOperation")
                val address = "measurement:$operationId"
                fun reopen() = checkNotNull(Vault(application).criticalStart(settings, employee, address))
                enter("0,0100")
                await("Данные сохранены. Нужна повторная проверка онлайн.")
                assertEquals(2, runBlocking { probeCount("measurementReads") })
                val prepared = reopen().getJSONObject("pending")
                assertTrue(prepared.getBoolean("checking"))
                runBlocking {
                    WifiApi(application).use { api ->
                        assertEquals(0, api.request(origin, "/__queue_probe").getJSONArray("measurement").length())
                    }
                }
                press("Проверить и отправить")
                await(success)
                assertEquals(3, runBlocking { probeCount("measurementReads") })
                assertTrue(!reopen().has("pending"))
                mark("preflight failure retained form until fresh check")
                fun checkBody(attempt: JSONObject, value: String) {
                    val body = JSONObject(attempt.getString("body"))
                    assertEquals("Проба", body.getString("parameter"))
                    assertEquals(value, body.getString("value"))
                    assertEquals("test", body.getString("unit"))
                    assertTrue(!body.has("mixingIndicator"))
                    assertEquals("synthetic", body.getJSONObject("sampleContext").getString("context"))
                    assertEquals(unpack(attempt).getString("occurredAt"), body.getString("occurredAt"))
                    assertTrue(!body.has("authorId"))
                }
                val ordinary = awaitReceipt("measurement", 1, 201).getJSONObject(0)
                checkBody(ordinary, "0.0100")
                assertEquals(prepared.getString("id"), ordinary.getString("key"))
                assertEquals(prepared.getString("body"), ordinary.getString("body"))
                val firstReading = unpack(ordinary)
                assertEquals(false, firstReading.getBoolean("replayed"))
                assertEquals(employee, firstReading.getString("authorId"))
                dialogs.checkReturn("measurement ${ordinary.getString("key")}", Page.WorkshopQueue, close = {
                    press("Закрыть")
                }) {
                    assertMissing("Журнал замеса · $criticalStage")
                }
                mark("ordinary measurement confirmed")
                enter("-2.500")
                val lost = awaitReceipt("measurement", 2, 201).getJSONObject(1)
                checkBody(lost, "-2.500")
                await("Нет подтверждения. Откройте измерение снова по Wi-Fi для проверки и повтора.")
                assertMissing(success)
                scenario.recreate()
                await(measure)
                press("На главный экран")
                press("Выйти")
                login("queue-b")
                await(criticalStage)
                assertMissing(measure)
                assertMissing("Повторить измерение")
                assertMissing("-2.500")
                press("На главный экран")
                press("Выйти")
                login("queue-a")
                press(measure)
                await("Повторить измерение")
                awaitReceipt("measurement", 2, 201)
                assertMissing(success)
                press("Повторить измерение")
                await(success)
                val retry = awaitReceipt("measurement", 3, 201).getJSONObject(2)
                for (field in listOf("key", "body", "path")) assertEquals(lost.getString(field), retry.getString(field))
                assertTrue(unpack(retry).getBoolean("replayed"))
                assertEquals(unpack(lost).getString("eventId"), unpack(retry).getString("eventId"))
                assertEquals(unpack(lost).getString("measurementId"), unpack(retry).getString("measurementId"))
                assertTrue(firstReading.getString("measurementId") != unpack(retry).getString("measurementId"))
                press("Закрыть")
                mark("measurement recovered with unchanged body and key after employee switch")

                // Recover a previous-format request with a synthetic observation before start.
                val oldKey = java.util.UUID.randomUUID().toString()
                val oldTime = "2000-01-01T00:00:00Z"
                val oldBody = JSONObject(ordinary.getString("body")).put("measurementId", oldKey)
                    .put("occurredAt", oldTime).put("value", "3.1400").toString()
                vault.saveCriticalStart(settings, checkNotNull(vault.session()), employee, address,
                    reopen().put("pending", JSONObject().put("id", oldKey).put("body", oldBody)))
                press(measure)
                press("Повторить измерение")
                val rejected = "Отклонено сервером. Оригиналы сохранены."
                await(rejected)
                val response = awaitReceipt("measurement", 4, 400).getJSONObject(3)
                assertEquals(oldKey, response.getString("key"))
                assertEquals(oldBody, response.getString("body"))
                val reason = unpack(response).getString("message")
                val detail = "$oldTime\nПроба · 3.1400 test\nsynthetic\n$reason"
                await(detail)
                assertMissing("Повторить измерение")
                assertMissing(success)
                press("Закрыть")
                scenario.recreate()
                press(measure)
                await(rejected)
                await(detail)
                press("Новое измерение")
                type("Параметр", "Другое наблюдение")
                press("Закрыть")
                val reopened = reopen()
                assertTrue(!reopened.has("pending"))
                val history = reopened.getJSONArray("rejected")
                assertEquals(1, history.length())
                val record = history.getJSONObject(0)
                assertEquals(oldKey, record.getString("id"))
                assertEquals(oldBody, record.getString("body"))
                assertEquals(employee, record.getString("authorId"))
                assertEquals("rejected", record.getString("status"))
                assertEquals("invalid_request", record.getString("code"))
                assertEquals(reason, record.getString("reason"))
                assertTrue(Vault(application).criticalStart(settings, fixture.getString("supervisor"), address) == null)
                assertTrue(Vault(application).criticalStart(settings, employee, "measurement:${fixture.getString("operation")}") == null)
                awaitReceipt("measurement", 4, 400)
                mark("rejected original preserved across vault reopen without retry")
                press("На главный экран")
                press("Приёмка упаковок")
                await("Ожидает приёмки")
                press("Принять · Учебная упаковка A")
                await("Место фактической приёмки")
                press("Android mix")
                press("Подтвердить приёмку упаковки")
                await("Принята · Android mix")
                await("Принять · Учебная упаковка B")
                awaitGone("Принять · Учебная упаковка A")
                assertMissing("Принять · Учебная упаковка A")
                mark("operator received one whole package")

                press("На главный экран")
                press("Выйти")
                login("queue-master")
                press("Журнал замеса · $criticalStage")
                await("Операция не закрыта")
                await("Не хватает обязательных замеров.\nНет замера массы суспензии.\nНет проведённого расхода.")
                await("По одному или нескольким компонентам нет записи о расходе.")
                awaitContaining("Нет расхода по компоненту ")
                await("Нет сведений о сверке расхода.")
                mark("supervisor journal: missing component consumption fact from server")
                await("Нет подтверждённого замера по коду · Вязкость, Плотность, Тонкость помола, Доля сухого остатка")
                for (value in listOf("0.0100", "-2.500")) {
                    awaitContaining("Без привязки к показателю\nПроба — $value test\nАвтор $employee")
                }
                press("Скрыть журнал")
                mark("supervisor reads both unbound measurements and missing codes")
                press("На главный экран")
                press("Приёмка упаковок")
                await("Принята · Android mix")
                await("Принять · Учебная упаковка B")
                assertMissing("Принять · Учебная упаковка A")
                mark("master sees the accepted and waiting packages")
            } finally {
                wifi(true)
            }
        }
    }
}
