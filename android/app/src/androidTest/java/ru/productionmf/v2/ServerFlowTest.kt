package ru.productionmf.v2

import android.app.Application
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.os.Process
import android.util.Base64
import android.util.Log
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.Modifier
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.test.core.app.ActivityScenario
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.viewModelScope
import androidx.room.withTransaction
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeNotNull
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.io.IOException
import java.net.URI
import java.time.Instant
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLException

// Keep the real Wi-Fi client and channel. No periodic poll is due within the assertion window.
private class SignalModel(private val app: Application, private val trace: ((String) -> Unit)? = null) : ViewModelProvider.Factory {
    val opening = CompletableDeferred<Unit>()
    val connected = CompletableDeferred<Unit>()
    val frame = CompletableDeferred<SyncSignal>()
    val nextFrame = CompletableDeferred<SyncSignal>()
    val releaseCritical = CompletableDeferred<Unit>()
    override fun <T : ViewModel> create(modelClass: Class<T>): T =
        modelClass.cast(FoundationModel(app, 300_000, trace) { api, settings, token ->
            opening.complete(Unit)
            api.signals(settings, token).onEach {
                if (it == SyncSignal.Connected) connected.complete(Unit)
                else if (!frame.complete(it)) nextFrame.complete(it)
                else if (it == SyncSignal.Critical) releaseCritical.await()
            }
        })!!
}

@RunWith(AndroidJUnit4::class)
class ServerFlowTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val application = instrumentation.targetContext.applicationContext as Application

    @Test fun enrollSignInAndRecoverOfflineDraftOnTestServer() = runBlocking {
        val asset = "mf-c14-server.json"
        val assets = instrumentation.context.assets
        val fixture = assets.list("")?.find { it == asset }
        assumeNotNull(fixture) // Ordinary connected tests have no server fixture.
        val settings = JSONObject(assets.open(asset).bufferedReader().use { it.readText() })
        val origin = settings.getString("origin")
        val organizationId = settings.getString("organizationId")
        val login = settings.getString("login")
        val newPassword = settings.getString("chiefPassword")
        val store = ViewModelStore()
        val factory = ViewModelProvider.AndroidViewModelFactory.getInstance(application)
        suspend fun createModel() = withContext(Dispatchers.Main) { ViewModelProvider(store, factory)[FoundationModel::class.java] }
        var model = createModel()
        var phase = "подготовка"
        suspend fun awaitState(ready: (UiState) -> Boolean): UiState {
            val state = try {
                withTimeout(90_000) { model.state.first { !it.busy && (it.error != null || ready(it)) } }
            } catch (error: TimeoutCancellationException) {
                val last = model.state.value
                throw AssertionError("$phase · экран ${last.page} · синхронизация ${last.syncError}", error)
            }
            assertNull("$phase · экран ${state.page} · синхронизация ${state.syncError}", state.error)
            return state
        }
        suspend fun act(label: String, action: FoundationModel.() -> Unit) = withContext(Dispatchers.Main) {
            phase = label
            action(model)
        }

        try {
            awaitWifiServer(origin)
            awaitState { it.page == Page.Setup }
            act("настройка сервера") { configure(origin, "test", organizationId) }
            val deviceId = checkNotNull(awaitState { it.page == Page.Device }.settings).deviceId
            act("регистрация устройства") { registerOrCheck() }
            awaitState { it.status == "pending" }

            val office = Office(origin)
            val temporary = office.request("/auth/login", JSONObject().put("organizationId", organizationId)
                .put("login", login).put("password", settings.getString("temporaryPassword")))
            assertEquals("password_change_required", temporary.getString("status"))
            val active = office.request("/auth/password", JSONObject().put("newPassword", newPassword))
            assertEquals("active", active.getString("status"))
            office.request("/devices/$deviceId/decision", JSONObject().put("status", "approved").put("reason", "Android CI"))

            act("проверка одобренного устройства") { registerOrCheck() }
            awaitState { it.page == Page.Login }
            act("вход начальника") { login(login, newPassword) }
            assertEquals(emptyList<CatalogItem>(), awaitState { it.page == Page.Home && it.draftAccess && it.catalog != null }.catalog?.items)
            act("открытие профиля") { openProfile() }
            assertEquals("chief", awaitState { it.page == Page.Profile }.profile?.role)
            act("открытие черновиков") { openHome(); openDrafts() }
            awaitState { it.page == Page.Drafts }

            switchWifi(false)
            awaitWifi(false)
            val args = InstrumentationRegistry.getArguments()
            val probe = args.getString("mfUntrustedPort")?.let { "https://10.0.2.2:$it" }
            suspend fun probeFailure(endpoint: String) = WifiApi(application).use { api ->
                runCatching { api.request(endpoint, "/auth/login", "POST", JSONObject()) }.exceptionOrNull()
            }
            if (args.getString("mfOriginalProof") == "required") {
                assertTrue(probeFailure(checkNotNull(probe)) is WifiUnavailable)
            }
            val proposed = CatalogItem(UUID.randomUUID().toString(), "ANDROID-CI-PRIVATE", "Пробная позиция", "finished", "шт.")
            val initialPlan = """{"source":{"type":"experimental"}}"""
            act("офлайн-сохранение черновика v3") { saveDraft(null, null, DraftSpec("Android CI offline draft", "", proposedItems = listOf(proposed), orderPlan = initialPlan)) {} }
            val draft = awaitState { it.drafts.size == 1 }.drafts.single()
            val original = checkNotNull(draft.outbox)
            assertTrue(original.delivery in setOf("local", "queued"))
            assertEquals("pending", original.processing)

            withContext(Dispatchers.Main) { store.clear() }
            model = createModel()
            phase = "перезапуск с черновиком"
            val reopened = awaitState { it.page == Page.Home && it.drafts.size == 1 }.drafts.single()
            assertEquals(draft.version, reopened.version)
            assertEquals(original.eventId, reopened.outbox?.eventId)

            switchWifi(true)
            awaitWifiServer(origin)
            if (probe != null) assertTrue(probeFailure(probe) is javax.net.ssl.SSLHandshakeException)
            phase = "доставка оригинала v3 после восстановления Wi-Fi"
            awaitState { it.drafts.singleOrNull()?.status == "Подтверждено сервером" }
            val server = office.request("/production-orders/drafts/${draft.version.id}")
            assertEquals(1, server.getInt("revision"))
            assertEquals(draft.version.spec.title, server.getJSONObject("spec").getString("title"))
            assertEquals(proposed, CatalogItem.from(server.getJSONObject("spec").getJSONArray("proposedItems").getJSONObject(0)))
            assertEquals(initialPlan, canonicalOrderPlan(server.getJSONObject("spec").getJSONObject("orderPlan")))
            val chiefSettings = checkNotNull(model.state.value.settings)
            val previous = WifiApi(application).use { api ->
                api.confirm(chiefSettings)
                val token = withContext(Dispatchers.IO) { checkNotNull(Vault(application).session()) }
                // android-route selects this method explicitly. Keep the extra read in the full android suite.
                if (args.getString("mfOriginalProof") == "required" || !args.containsKey("class")) {
                    val author = server.getString("ownerId")
                    val profile = ProfileStore(application, Vault(application), chiefSettings, author)
                    val raw = checkNotNull(profile.use { it.drafts().original(original.eventId) }).original
                    Log.i("MFInboundTrace", "inbound A7.5 GET start id=${original.eventId}")
                    val proof = api.request(origin, "/sync/events/${original.eventId}?original=sha256", token = token)
                    assertEquals(original.eventId, proof.getString("eventId"))
                    assertEquals(originalFingerprint(original.eventId, raw, author, deviceId), proof.getString("originalSha256"))
                    Log.i("MFInboundTrace", "inbound A7.5 GET matched id=${original.eventId}")
                }
                val batch = SyncPackage(api.request(origin, "/sync/regular", token = token), "regular")
                assertEquals(draft.version.id, batch.drafts(server.getString("ownerId")).single().id)
                batch.cursor
            }
            val plan = JSONObject(initialPlan)
                .put("result", JSONObject().put("kind", "finished").put("itemId", proposed.itemId).put("quantity", "1.25")
                    .put("unit", proposed.unit).put("format", "Учебный"))
                .put("route", JSONObject().put("mixing", false))
                .put("requirements", JSONObject()
                    .put("stageDependencies", JSONArray())
                    .put("operations", JSONArray().put(JSONObject().put("stage", "Сверка").put("critical", false).put("requirements", "Учебное требование")))
                    .put("criteria", JSONArray().put(JSONObject().put("field", "Условная мера").put("unit", "мм").put("comparison", "min")
                        .put("value", "1.2").put("method", "Контроль / \"проба\""))))
            act("сохранение полной ревизии") { saveDraft(reopened.version, original.eventId, reopened.version.spec.copy(orderPlan = canonicalOrderPlan(plan))) {} }
            val complete = awaitState { it.drafts.singleOrNull()?.let { view ->
                view.version.revision == 2 && view.status == "Подтверждено сервером"
            } == true }.drafts.single()
            checkRegularRetry(chiefSettings, server, previous)
            act("открытие списка ПЗ") { openOrders() }
            awaitState { it.page == Page.Orders }
            val id = UUID.randomUUID().toString()
            val submit = JSONObject().put("draftId", complete.version.id).put("draftRevision", 2).put("orderId", id)
            act("направление ПЗ") { orderRequest(ordersPath, submit, UUID.randomUUID().toString()) { response ->
                assertEquals(id, response.getString("orderId"))
                assertEquals("submitted", response.getString("status"))
            } }
            awaitState { !it.busy }
            assertEquals("submitted", office.request("$ordersPath/$id").getString("status"))
            assertEquals(0, office.request("/items").getJSONArray("items").length())

            awaitState { it.techCards != null && it.inventory != null }
            act("открытие техкарт") { openTechCards() }
            awaitState { it.page == Page.TechCards }
            val cardId = UUID.randomUUID().toString()
            val requirements = JSONObject()
                .put("stageDependencies", JSONArray())
                .put("applicability", JSONObject().put("product", "Синтетический объект")
                    .put("format", "Условный").put("resultKind", "intermediate"))
                .put("operations", JSONArray(listOf(JSONObject().put("stage", "Учёт результата")
                    .put("critical", true).put("requirements", "Фиксировать пробное значение"))))
            act("создание техкарты") { writeTechCard(techCardsPath, JSONObject().put("cardId", cardId).put("code", "ANDROID-CI-CARD")
                .put("reason", "Проверка Android").put("requirements", requirements), UUID.randomUUID().toString()) {} }
            val version = checkNotNull(awaitState { it.techCards?.cards?.size == 1 }.techCards).cards.single()
                .getString("headVersionId")
            val decisionPath = "$techCardsPath/$cardId/versions/$version/decision"
            act("публикация техкарты") { writeTechCard(decisionPath, JSONObject().put("action", "publish").put("reason", "Проверка утверждения"),
                UUID.randomUUID().toString()) {} }
            awaitState { it.techCards?.cards?.singleOrNull()?.optString("defaultPublishedVersionId") == version }
            act("отзыв техкарты") { writeTechCard(decisionPath, JSONObject().put("action", "withdraw").put("severity", "critical")
                .put("reason", "Проверка отзыва"), UUID.randomUUID().toString()) {} }
            val withdrawn = awaitState {
                it.techCards?.cards?.singleOrNull()?.getJSONArray("versions")?.getJSONObject(0)?.getString("status") == "withdrawn"
            }
            assertTrue(checkNotNull(withdrawn.techCards).cards.single().isNull("defaultPublishedVersionId"))

            val workshop = settings.getString("workshopId")
            val warehouseLogin = "warehouse-ci"
            val warehouseTemporary = UUID.randomUUID().toString()
            office.request("/employees", JSONObject().put("login", warehouseLogin).put("name", "Warehouse CI")
                .put("role", "warehouse").put("temporaryPassword", warehouseTemporary)
                .put("workshopIds", JSONArray(listOf(workshop))), expected = 201)
            val qaLogin = "qa-ci"
            val qaTemporary = UUID.randomUUID().toString()
            val qaEmployee = office.request("/employees", JSONObject().put("login", qaLogin).put("name", "QA CI")
                .put("role", "qa").put("temporaryPassword", qaTemporary)
                .put("workshopIds", JSONArray(listOf(workshop))), expected = 201)
            val shelf = office.request("/inventory/locations", JSONObject().put("workshopId", workshop).put("code", "Shelf CI"),
                expected = 201).getString("locationId")
            act("выход начальника") { logout() }
            awaitState { it.page == Page.Login }
            act("вход кладовщика") { login(warehouseLogin, warehouseTemporary) }
            awaitState { it.page == Page.Password }
            val warehousePassword = settings.getString("warehousePassword")
            act("смена пароля кладовщика") { changePassword(warehousePassword, warehousePassword) }
            val warehouse = awaitState { it.inventory != null && it.catalog != null && it.inboundAccess }
            assertEquals(shelf, warehouse.inventory?.locations?.single()?.locationId)
            assertTrue(warehouse.drafts.isEmpty())
            assertNull(warehouse.techCards)
            val material = CatalogItem(UUID.randomUUID().toString(), "ANDROID-CI-RAW", "Материал CI", "raw", "г")
            act("создание номенклатуры") { saveWarehouseItem(material) {} }
            awaitState { it.catalog?.items?.contains(material) == true }
            val qaOffice = Office(origin)
            qaOffice.request("/auth/login", JSONObject().put("organizationId", organizationId)
                .put("login", qaLogin).put("password", qaTemporary))
            val qaPassword = settings.getString("qaPassword")
            qaOffice.request("/auth/password", JSONObject().put("newPassword", qaPassword))
            val requirementsPath = "/incoming-quality/items/${material.itemId}/versions"
            val qaVersion = qaOffice.request(requirementsPath, JSONObject().put("baseRevision", 0).put("required", true)
                .put("program", "TEST-PROGRAM").put("reason", "CI synthetic")
                .put("criteria", JSONArray(listOf(JSONObject().put("field", "Synthetic observation").put("unit", "category")
                    .put("criterion", "TEST-CRITERION").put("method", "TEST-METHOD")))), expected = 201)
            val receiptId = UUID.randomUUID().toString()
            val inbound = InboundReceipt(UUID.randomUUID().toString(), UUID.randomUUID().toString(), material.itemId,
                "Лот CI", null, "Производитель CI", "Поставщик CI", shelf, "3.5", true,
                Instant.now().toString(), null, null, listOf(
                    InboundPackage(UUID.randomUUID().toString(), "A", "Пакет", "1.5"),
                    InboundPackage(UUID.randomUUID().toString(), "B", "Пакет", "2"),
                ), arrivalAtCapture = true)
            switchWifi(false)
            awaitWifi(false)
            act("сохранение поступления офлайн") { saveInbound(receiptId, inbound) {} }
            val received = awaitState { it.pendingInbound.size == 1 }.pendingInbound.single()
            assertEquals("pending", received.status.processing)
            assertTrue(received.receipt.anchorUncertaintyMillis > 0)
            assertTrue("Inbound fields changed", inbound == received.receipt.copy(arrivedAt = inbound.arrivedAt, anchorUncertaintyMillis = 0))
            withContext(Dispatchers.Main) { store.clear() }
            model = createModel()
            phase = "перезапуск с ожидающим поступлением"
            val cached = awaitState { it.pendingInbound.size == 1 }
            assertEquals(received.eventId, cached.pendingInbound.single().eventId)
            assertTrue(checkNotNull(cached.inventory).positions.isEmpty())
            val vault = Vault(application)
            val activeSettings = checkNotNull(cached.settings)
            val warehouseAuthor = withContext(Dispatchers.IO) {
                vault.queueScopes().filter { it.settings.scope == activeSettings.scope }.single { scope ->
                    ProfileStore(application, vault, scope.settings, scope.author).use {
                        it.drafts().original(received.eventId) != null
                    }
                }.author
            }
            val warehouseStore = ProfileStore(application, vault, activeSettings, warehouseAuthor)
            val signedOriginal = warehouseStore.use { checkNotNull(it.drafts().original(received.eventId)).original }

            // Close the warehouse session while its original is still queued and Wi-Fi is down.
            act("закрытие офлайн-сессии кладовщика") { logout() }
            val loggedOut = awaitState { it.page == Page.Login }
            assertNull(loggedOut.profile)
            assertTrue(loggedOut.pendingInbound.isEmpty())
            assertTrue("Warehouse original changed", signedOriginal == warehouseStore.use { it.drafts().original(received.eventId)?.original })

            act("вход ОТК без Wi-Fi") { login(qaLogin, qaPassword) }
            val refused = withTimeout(90_000) { model.state.first { !it.busy } }
            assertEquals(WifiUnavailable().message, refused.error)
            assertEquals(Page.Login, refused.page)
            assertNull(refused.profile)
            assertTrue(refused.pendingInbound.isEmpty() && refused.drafts.isEmpty())
            assertNull(vault.session())
            val recovering = ProfileStore(application, Vault(application), activeSettings, warehouseAuthor)
            assertEquals(signedOriginal, recovering.use { it.drafts().original(received.eventId)?.original })
            checkConcurrentSelection(recovering, warehouseStore, received.eventId)

            switchWifi(true)
            awaitWifiServer(origin)
            act("вход ОТК после восстановления Wi-Fi") { login(qaLogin, qaPassword) }
            val qualityProfile = awaitState { it.inventory != null && it.profile?.role == "qa" }
            assertTrue(qualityProfile.pendingInbound.isEmpty())
            assertTrue(qualityProfile.drafts.isEmpty())

            // WorkManager may already have delivered this event. Trace only this author's row.
            fun trace(message: String) = Log.i("MFInboundTrace", "inbound $message")
            var visited = false
            var deliveryError: Exception? = null
            val retry = WifiApi(application).use { api ->
                deliverClosedQueues(application, vault) { scope, profile ->
                    val target = scope.author == warehouseAuthor && scope.settings.scope == activeSettings.scope
                    if (target) visited = true
                    try {
                        api.confirm(scope.settings)
                        pushDraftOriginals(profile, api, scope.settings,
                            maySend = { !vault.activeQueue(scope.settings, scope.author) })
                    } catch (failure: Exception) {
                        if (target) deliveryError = failure
                        throw failure
                    }
                }
            }
            assertTrue("Warehouse original changed", signedOriginal == warehouseStore.use { it.drafts().original(received.eventId)?.original })
            trace("visited=$visited retryAnyQueue=$retry")
            deliveryError?.let { trace("deliveryError=${it.javaClass.simpleName}") }

            suspend fun receiptStatus(): String {
                val permit = JSONObject(signedOriginal).getJSONObject("offlineProof").getString("signedPermit")
                return try {
                    val receipt = WifiApi(application).use { api ->
                        api.request(origin, "/sync/events/${received.eventId}", token = "draft-delivery.$permit")
                    }
                    val state = receipt.getString("processingStatus")
                    if (receipt.getString("eventId") != received.eventId) "identity_mismatch" else when (state) {
                        "received", "waiting_dependency", "applied", "conflict", "rejected" -> state
                        else -> "unknown"
                    }
                } catch (failure: IOException) {
                    if (failure is ApiRejected) "HTTP-${failure.status}" else failure.javaClass.simpleName
                }
            }

            val before = checkNotNull(warehouseStore.use { it.drafts().outbox(received.eventId) })
            val receiptState = receiptStatus()
            trace("preSnapshot room=${before.delivery}/${before.processing} receipt=$receiptState")
            assertNull("Warehouse delivery failed", deliveryError?.javaClass?.simpleName)
            assertEquals("preSnapshot Room delivery", "received", before.delivery)
            assertEquals("preSnapshot Room processing", "applied", before.processing)
            assertEquals("preSnapshot receipt", "applied", receiptState)
            val physical = office.request("/inventory/snapshot")

            suspend fun verifySnapshot(snapshot: JSONObject, field: String) {
                val positions = snapshot.getJSONArray("positions").objects()
                val movements = snapshot.getJSONArray("movements").objects()
                val asOf = Instant.parse(snapshot.getString("asOf"))
                trace("$field snapshot asOf=$asOf positions=${positions.size} movements=${movements.size}")

                // These later reads cannot establish the receipt state at the snapshot's asOf.
                val row = checkNotNull(warehouseStore.use { it.drafts().outbox(received.eventId) })
                val reason = when (row.reasonCode) {
                    null -> "none"
                    "invalid_offline_proof", "invalid_request", "permission_denied", "inventory_conflict",
                    "envelope_too_large", "idempotency_mismatch" -> row.reasonCode
                    else -> "other"
                }
                trace("$field postSnapshot room=${row.delivery}/${row.processing} reason=$reason")
                val status = receiptStatus()
                trace("$field postSnapshot receipt=$status")
                assertEquals("$field snapshot", listOf("1.5", "2"), positions.map { it.getString(field) })
                assertEquals("$field movement count", 2, movements.size)
                assertTrue("$field event and action", movements.all {
                    it.getString("eventId") == received.eventId && it.getString("physicalActionId") == receiptId
                })
                if (field == "physicalQuantity") {
                    assertTrue(positions.all { it.getString("availableQuantity") == "0" })
                    assertTrue(positions.all { it.getString("qualityReason") == "incoming_pending" })
                    assertEquals("postSnapshot Room delivery", "received", row.delivery)
                    assertEquals("postSnapshot Room processing", "applied", row.processing)
                }
                assertEquals("$field postSnapshot receipt", "applied", status)
            }
            verifySnapshot(physical, "physicalQuantity")

            act("открытие входного контроля") { openIncomingQuality() }
            awaitState { it.page == Page.IncomingQuality }
            val qaPath = "/incoming-quality/cases/$receiptId"
            act("заключение ОТК") { qualityAction { api ->
                val selected = api(qaPath)
                assertEquals("pending", selected.getString("state"))
                assertEquals(qaVersion.getString("versionId"), selected.getString("versionId"))
                val payload = JSONObject().put("number", "ANDROID-QA-CI").put("inspectedOn", Instant.now().toString().take(10))
                    .put("expectedAttempt", 0).put("conclusion", "positive").put("reason", "CI synthetic")
                    .put("observations", JSONArray(listOf(JSONObject().put("field", "Synthetic observation")
                        .put("value", "Synthetic value").put("observedAt", Instant.now().toString()))))
                    .put("results", JSONArray(listOf(JSONObject().put("field", "Synthetic observation").put("result", "conforms"))))
                val author = qaEmployee.getString("employeeId")
                checkQualityFile(api, qaPath, author, warehouseAuthor, payload, office)
                verifySnapshot(office.request("/inventory/snapshot"), "physicalQuantity")
                val key = UUID.randomUUID().toString()
                val report = api("$qaPath/reports", payload, key)
                val replay = api("$qaPath/reports", payload, key)
                assertEquals(report.getString("reportId"), replay.getString("reportId"))
                val saved = qaOffice.request(qaPath).getJSONArray("reports").objects().single()
                assertEquals(report.getString("reportId"), saved.getString("reportId"))
                assertEquals(author, saved.getString("authorId"))
                assertEquals(payload.getJSONArray("fileIds").toString(), saved.getJSONArray("fileIds").toString())
                assertEquals("positive", report.getString("conclusion"))
                assertEquals(qaVersion.getString("versionId"), report.getString("versionId"))
            } }
            awaitState { it.page == Page.IncomingQuality }
            val warehouseOffice = Office(origin)
            warehouseOffice.request("/auth/login", JSONObject().put("organizationId", organizationId)
                .put("login", warehouseLogin).put("password", warehousePassword))
            val qaFile = qaOffice.request("$qaPath/files").getJSONArray("files").objects().single().getString("fileId")
            assertEquals(0, warehouseOffice.request("$qaPath/files").getJSONArray("files").length())
            val hidden = warehouseOffice.request("$qaPath/files/$qaFile/parts/0", expected = 404)
            assertEquals("not_found", hidden.getString("code"))
            val denied = warehouseOffice.request("$qaPath/files/$qaFile/parts/1",
                JSONObject().put("base64", "Yg=="), expected = 404, method = "PUT")
            assertEquals("not_found", denied.getString("code"))
            assertTrue(signedOriginal == warehouseStore.use { it.drafts().original(received.eventId)?.original })
            val after = office.request("/inventory/snapshot")
            verifySnapshot(after, "availableQuantity")
            val legacy = JSONObject(after.toString())
            legacy.getJSONArray("positions").objects().forEach { it.remove("isolatedQuantity") }
            assertEquals(2, InventorySnapshot.from(legacy).positions.size)
            val row = legacy.getJSONArray("positions").getJSONObject(0)
            row.remove("qualityReason")
            assertEquals(2, InventorySnapshot.from(legacy).positions.size)
            for (reason in listOf("expired", "incoming_negative", false)) {
                row.put("qualityReason", reason)
                assertTrue(runCatching { InventorySnapshot.from(legacy) }.isFailure)
            }
            row.put("qualityReason", JSONObject.NULL)
            assertEquals(2, InventorySnapshot.from(legacy).positions.size)
            for (bad in listOf(JSONObject.NULL, 1, "-1", "0.5", "1e2")) {
                row.put("isolatedQuantity", bad)
                assertTrue(runCatching { InventorySnapshot.from(legacy) }.isFailure)
            }
            assertEquals(1, qaOffice.request(qaPath).getJSONArray("reports").length())

            phase = "A5.8 · назначение повторного контроля"
            withContext(Dispatchers.Main) { store.clear() }
            val watched = SignalModel(application) { stage ->
                trace("A5.8 sync=$stage elapsed=${android.os.SystemClock.elapsedRealtime()}")
                if (stage.startsWith("failed ")) {
                    val cm = application.getSystemService(ConnectivityManager::class.java)
                    val route = cm.getNetworkCapabilities(cm.activeNetwork)
                    val wifi = route?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                    val vpn = route?.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
                    val cellular = route?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
                    val candidates = cm.allNetworks.count { network ->
                        val caps = cm.getNetworkCapabilities(network) ?: return@count false
                        wifiAllowed(caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI),
                            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR),
                            caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN),
                            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN))
                    }
                    trace("A5.8 defaultWifi=$wifi defaultVpn=$vpn defaultCellular=$cellular eligibleWifi=$candidates")
                }
            }
            model = withContext(Dispatchers.Main) { ViewModelProvider(store, watched)[FoundationModel::class.java] }
            var step = "connect"
            fun signalStep(next: String) {
                step = next
                val state = model.state.value
                val pending = state.inventory?.positions?.count { it.optString("qualityReason") == "incoming_pending" }
                trace("A5.8 step=$step page=${state.page} role=${state.profile?.role} sites=${state.profile?.workshops?.size} " +
                    "network=${model.queueNetworkChanges.value} synced=${state.receiptNetwork} error=${state.syncError != null} " +
                    "opening=${watched.opening.isCompleted} connected=${watched.connected.isCompleted} frame=${watched.frame.isCompleted} pending=$pending")
            }
            val reassessment = try {
                withTimeout(30_000) {
                    signalStep("connect")
                    watched.connected.await()
                    signalStep("profile")
                    model.state.first { it.receiptNetwork != null && it.profile?.workshops == listOf("Test") }
                }
                verifyQualitySignal(model, watched, qaOffice, after, qaVersion, ::signalStep)
            } catch (timeout: TimeoutCancellationException) {
                signalStep("timeout-$step")
                throw timeout
            }
            trace("A5.8 critical held then released, fresh HTTPS zero availability on both packages")
            assertEquals(signedOriginal, warehouseStore.use { it.drafts().original(received.eventId)?.original })
            phase = "A5.8 · смена участков ОТК"
            val employeePath = "/employees/" + qaEmployee.getString("employeeId")
            suspend fun changeSites(ids: List<String>) {
                office.request(employeePath, JSONObject().put("workshopIds", JSONArray(ids)), method = "PATCH")
            }
            WifiApi(application).use { api ->
                val observer = deviceToken(api, activeSettings, qaLogin, qaPassword)
                withTimeout(30_000) {
                    api.signals(activeSettings, observer).first { signal ->
                        if (signal == SyncSignal.Connected) changeSites(emptyList())
                        signal == SyncSignal.Critical
                    }
                    assertEquals(SyncSignal.Critical, watched.nextFrame.await())
                    val access = checkNotNull(SyncPackage(api.request(origin, "/sync/critical", token = observer), "critical").access())
                    assertEquals(qaEmployee.getString("employeeId"), access.author)
                    assertTrue(profileView(access.profile).workshops.isEmpty())
                    assertEquals(0, checkNotNull(access.inventory).getJSONArray("positions").length())
                    model.state.first { it.profile?.role == "qa" && it.profile?.workshops?.isEmpty() == true }
                    api.revoke(activeSettings, observer)
                    assertNull(api.signals(activeSettings, observer).firstOrNull())
                }
            }
            withContext(Dispatchers.Main) { store.clear() }
            changeSites(listOf(workshop)) // No connected client can receive this change.
            recordMissedRestriction(qaOffice, reassessment, after.getString("asOf"))
            val restoredAccess = WifiApi(application).use { api ->
                val httpsOnly = deviceToken(api, activeSettings, qaLogin, qaPassword)
                val response = api.request(origin, "/sync/critical", token = httpsOnly)
                val change = response.getJSONArray("changes").getJSONObject(0)
                val access = CriticalAccess.from(change)
                val inventory = checkNotNull(access.inventory)
                val rows = InventorySnapshot.from(inventory).positions
                assertEquals(2, rows.size)
                assertTrue(rows.all { it.getString("qualityReason") == "incoming_negative" && it.getString("availableQuantity") == "0" })
                inventory.put("scopeRevision", inventory.whole("scopeRevision") + 1)
                assertTrue(runCatching { CriticalAccess.from(change) }.isFailure)
                api.revoke(activeSettings, httpsOnly)
                access.scopeRevision
            }
            val qa = qaEmployee.getString("employeeId")
            val qaStore = ProfileStore(application, vault, activeSettings, qa)
            cancelCriticalModel(store, qaStore, restoredAccess)
            model = createModel()
            val recovered = awaitState { it.profile?.workshops == listOf("Test") && it.profile?.role == "qa" }
            assertTrue(recovered.pendingInbound.isEmpty())
            val restricted = awaitState {
                it.inventory?.positions?.count { row -> row.optString("qualityReason") == "incoming_negative" } == 2
            }
            assertTrue(checkNotNull(restricted.inventory).positions.all { it.getString("availableQuantity") == "0" })
            qaStore.use { db ->
                assertEquals(restoredAccess, JSONObject(checkNotNull(db.profiles().get(qa)).confirmedJson).whole("scopeRevision"))
                assertNull(db.drafts().original(received.eventId))
            }
            assertTrue(signedOriginal == warehouseStore.use { it.drafts().original(received.eventId)?.original })
            trace("A5.8 cancelled model rolled back, new access committed, warehouse original preserved")
            trace("A5.8 missed negative decision recovered with restored workshop")
            trace("A5.8 WSS critical GET confirmed, revoked observer denied, missed workshop recovered")
            office.request("/devices/$deviceId/decision", JSONObject().put("status", "revoked").put("reason", "Android CI"))
            val revoked = withTimeout(90_000) {
                model.state.first { !it.busy && it.page == Page.Device && it.error != null }
            }
            assertNull(revoked.profile)
            assertTrue(revoked.pendingInbound.isEmpty())
            withTimeout(10_000) {
                while (withContext(Dispatchers.IO) { vault.session() != null }) delay(50)
            }
            withContext(Dispatchers.Main) { store.clear() }
            model = createModel()
            phase = "перезапуск после отзыва устройства"
            val restarted = awaitState { it.page == Page.Device }
            assertNull(restarted.profile)
            assertTrue(restarted.pendingInbound.isEmpty())
        } finally {
            withContext(Dispatchers.Main) { store.clear() }
            switchWifi(true)
        }
    }

    private suspend fun cancelCriticalModel(models: ViewModelStore, profile: ProfileStore, revision: Long) =
        withTimeout(30_000) {
            suspend fun snapshot() = profile.use { db ->
                checkNotNull(db.profiles().get(profile.employeeId)) to db.drafts().cursor("critical")
            }
            val before = snapshot()
            assertTrue(JSONObject(before.first.confirmedJson).whole("scopeRevision") < revision)
            val written = CompletableDeferred<Unit>()
            val release = CountDownLatch(1)
            lateinit var oldScope: CoroutineScope
            val factory = SignalModel(application) { phase ->
                if (phase == "critical-profile-written") {
                    written.complete(Unit)
                    check(release.await(30, TimeUnit.SECONDS))
                    oldScope.coroutineContext.ensureActive()
                }
            }
            oldScope = withContext(Dispatchers.Main) { ViewModelProvider(models, factory)[FoundationModel::class.java].viewModelScope }
            val read = try {
                written.await()
                val waiting = async(start = CoroutineStart.UNDISPATCHED) { snapshot() }
                assertFalse(waiting.isCompleted)
                withContext(Dispatchers.Main) { models.clear() }
                waiting
            } finally {
                release.countDown()
            }
            assertTrue("Cancelled critical package escaped rollback", before == read.await())
            assertFalse(factory.opening.isCompleted)
        }

    private suspend fun checkRegularRetry(settings: ServerSettings, first: JSONObject, previous: String) {
        val vault = Vault(application)
        val token = withContext(Dispatchers.IO) { checkNotNull(vault.session()) }
        val owner = first.getString("ownerId")
        // Keep the failure trigger out of the active profile and its background sync.
        val replica = ProfileStore(application, vault, settings.copy(instanceId = UUID.randomUUID().toString()), owner)
        val initial = confirmedDraft(first, owner)
        replica.commitRegular(previous, listOf(initial))
        suspend fun pull() = WifiApi(application).use { api ->
            api.confirm(settings)
            SyncPackage(api.request(settings.origin, "/sync/regular?cursor=$previous", token = token), "regular")
        }
        val batch = pull()
        val next = batch.drafts(owner).single()
        assertEquals(initial.id, next.id)
        assertEquals(2, next.revision)
        assertTrue(!batch.more && previous != batch.cursor)
        replica.use { db ->
            db.openHelper.writableDatabase.execSQL("""CREATE TRIGGER interrupt_cursor BEFORE INSERT ON sync_cursors
                WHEN NEW.stream = 'regular' AND EXISTS (SELECT 1 FROM confirmed_drafts WHERE revision = 2)
                BEGIN SELECT RAISE(ABORT, 'T13 interrupted'); END""")
        }
        val failure = runCatching { replica.commitRegular(batch.cursor, listOf(next)) }.exceptionOrNull()
        assertTrue("Expected cursor write failure: $failure", failure?.message?.contains("T13 interrupted") == true)
        replica.use { db ->
            assertEquals(previous, db.drafts().cursor("regular"))
            assertEquals(listOf(initial), db.drafts().confirmed())
            db.openHelper.writableDatabase.execSQL("DROP TRIGGER interrupt_cursor")
        }
        val retry = pull()
        assertEquals(batch.cursor, retry.cursor)
        assertEquals(listOf(next), retry.drafts(owner))
        repeat(2) { replica.commitRegular(retry.cursor, retry.drafts(owner)) }
        replica.use { db ->
            assertEquals(retry.cursor, db.drafts().cursor("regular"))
            assertEquals(listOf(next), db.drafts().confirmed())
        }
        Log.i("MFInboundTrace", "inbound T13 regular rollback=1 retry=2 replay=2")
    }

    private suspend fun checkQualityFile(api: QualityRequest, path: String, author: String, warehouseAuthor: String,
        report: JSONObject, chief: Office) {
        val caseId = path.substringAfterLast('/')
        val first = "a".repeat(262_144)
        val sha = sourceChecksum(first + "b")
        val picked = File.createTempFile("upload-", ".txt", application.cacheDir)
        picked.writeText(first + "b")
        val id = api.uploads(caseId).stage(Uri.fromFile(picked), emptyList())
        assertEquals(id, api.uploads(caseId).stage(Uri.fromFile(picked), emptyList()))
        check(picked.delete())
        val file = "$path/files/$id"
        val settings = checkNotNull(Vault(application).settings())
        val routes = mutableListOf<String>()
        suspend fun deliver(lose: String) {
            val reopened = api.uploads(caseId)
            assertEquals(id, reopened.pending(emptyList()).keys.single())
            routes.clear()
            val failure = runCatching {
                reopened.resume(id, QualityRequest { route, body, key, method ->
                    routes.add(route)
                    val reply = api.request(route, body, key, method)
                    if (route == lose) throw IOException("lost $route")
                    reply
                })
            }.exceptionOrNull()
            assertEquals("lost $lose", failure?.message)
        }
        for (wrong in listOf(
            OriginalUploads(application, settings, warehouseAuthor, "qa", caseId),
            OriginalUploads(application, settings.copy(deviceId = "other"), author, "qa", caseId),
            OriginalUploads(application, settings.copy(environment = "other"), author, "qa", caseId),
            OriginalUploads(application, settings, author, "supplier", caseId),
            api.uploads(UUID.randomUUID().toString()),
        )) {
            assertTrue(wrong.pending(emptyList()).isEmpty())
            assertTrue(runCatching { wrong.resume(id, api) }.exceptionOrNull() is java.io.FileNotFoundException)
        }
        suspend fun part(index: Int, bytes: String) {
            val body = JSONObject().put("base64", Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP))
            assertTrue(api.request("$file/parts/$index", body, null, "PUT").getBoolean("stored"))
        }
        suspend fun reject(status: Int, code: String, action: suspend () -> Unit) {
            try {
                action()
                throw AssertionError("Expected $code")
            } catch (error: ApiRejected) {
                assertEquals(status, error.status)
                assertEquals(code, error.code)
            }
        }
        report.put("fileIds", JSONArray().put(id.toString()))
        val key = UUID.randomUUID().toString()
        reject(400, "invalid_request") { api("$path/reports", report, key) }
        deliver("$file/parts/0")
        assertEquals(listOf(file, "$file/parts/0"), routes)
        reject(409, "checksum_mismatch") { part(0, "x".repeat(first.length)) }
        reject(409, "file_required") { api("$file/verify", JSONObject()) }
        assertEquals(0, chief.request("$path/files").getJSONArray("files").length())
        reject(404, "not_found") { api("$file/parts/0") }
        deliver("$file/parts/1")
        assertEquals(listOf(file, "$file/parts/1"), routes)
        reject(400, "invalid_request") { api("$path/reports", report, key) }
        assertEquals(0, api(path).getJSONArray("reports").length())
        assertEquals("pending", api(path).getString("state"))
        deliver("$file/verify")
        assertEquals(listOf(file, "$file/verify"), routes)
        withContext(Dispatchers.IO) {
            val entered = CompletableDeferred<Unit>()
            val release = CompletableDeferred<Unit>()
            routes.clear()
            val manual = launch {
                api.uploads(caseId).resume(id, QualityRequest { route, body, key, method ->
                    entered.complete(Unit)
                    release.await()
                    routes.add(route)
                    api.request(route, body, key, method)
                })
            }
            entered.await()
            val automatic = async(start = CoroutineStart.UNDISPATCHED) {
                api.uploads(caseId).resume(id, QualityRequest { route, body, key, method ->
                    routes.add(route)
                    api.request(route, body, key, method)
                }, automatic = true)
            }
            assertFalse(automatic.isCompleted)
            release.complete(Unit)
            manual.join()
            automatic.await()
        }
        assertEquals(listOf(file), routes)
        val verified = api("$file/verify", JSONObject())
        assertTrue(!verified.isNull("verifiedAt"))
        assertEquals(verified.getString("verifiedAt"), api("$file/verify", JSONObject()).getString("verifiedAt"))
        val listed = chief.request("$path/files").getJSONArray("files").objects().single()
        assertEquals(id.toString(), listed.getString("fileId"))
        assertEquals(262145L, listed.whole("sizeBytes"))
        assertTrue(api.uploads(caseId).pending(listOf(listed)).isEmpty())
        assertEquals(id, api.uploads(caseId).pending(emptyList()).keys.single())
        Log.i("MFInboundTrace", "inbound T13 upload reopen PUT losses 0,1,verify device=${settings.deviceId} file=$id")
        assertEquals(author, listed.getString("authorId"))
        assertEquals(sha, listed.getString("sha256"))
        assertEquals("qa", listed.getString("source"))
        val destination = File.createTempFile("export-", ".txt", application.cacheDir)
        try {
            val uri = Uri.fromFile(destination)
            destination.writeText("untouched")
            suspend fun interrupted(corrupt: Boolean) {
                val requests = mutableListOf<String>()
                val connection = QualityRequest { route, body, requestKey, method ->
                    assertEquals("GET", method)
                    requests.add(route)
                    val response = api.request(route, body, requestKey, method)
                    if (route.endsWith("/1")) {
                        assertEquals("untouched", destination.readText())
                        if (!corrupt) throw IOException("lost last part")
                        response.put("base64", "eA==") // x instead of b, same length
                    }
                    response
                }
                val failure = runCatching { downloadOriginal(application, connection, "$path/files", listed, uri) }.exceptionOrNull()
                assertEquals(listOf("$file/parts/0", "$file/parts/1"), requests)
                if (corrupt) {
                    assertTrue(failure is IllegalArgumentException)
                    assertEquals("Проверка целостности оригинала не пройдена", failure?.message)
                } else {
                    assertTrue(failure is IOException)
                    assertEquals("lost last part", failure?.message)
                }
                assertEquals("untouched", destination.readText())
            }
            interrupted(false)
            interrupted(true)
            val retry = api("$path/files").getJSONArray("files").objects().single()
            for (field in listOf("fileId", "source", "authorId", "sha256", "sizeBytes", "verifiedAt")) {
                assertEquals(field, listed.get(field), retry.get(field))
            }
            downloadOriginal(application, api, "$path/files", retry, uri)
            assertTrue(destination.readBytes().contentEquals((first + "b").toByteArray()))
            assertEquals(sha, sourceChecksum(destination.readText()))
            Log.i("MFInboundTrace", "inbound T13 GET loss and corruption withheld, retry qa file=$id author=$author sha256=$sha")
        } finally {
            destination.delete()
        }
        Log.i("MFInboundTrace", "inbound T13 missing and unverified rejected, corrupt replay refused, verified SHA-256")
    }

    private suspend fun checkConcurrentSelection(recovering: ProfileStore, sending: ProfileStore, eventId: String) {
        withContext(Dispatchers.IO) {
            val reading = CompletableDeferred<Unit>()
            val release = CompletableDeferred<Unit>()
            launch {
                recovering.use { db ->
                    db.withTransaction {
                        assertTrue(db.drafts().outstanding().any { it.eventId == eventId })
                        reading.complete(Unit)
                        release.await()
                    }
                }
            }
            reading.await()
            // Run up to the first suspension while the other transaction is still open.
            val selected = async(start = CoroutineStart.UNDISPATCHED) {
                sending.use { db ->
                    assertTrue("Overlapping Room access to the warehouse profile", release.isCompleted)
                    db.withTransaction { db.drafts().deliveryBatch().map { it.first.eventId } }
                }
            }
            release.complete(Unit)
            assertTrue(eventId in selected.await())
        }
    }

    @Test fun interruptedRegularPull() = runBlocking {
        val encoded = InstrumentationRegistry.getArguments().getString("mfPullFixture")
        assumeNotNull(encoded)
        val fixture = JSONObject(Base64.decode(encoded, Base64.DEFAULT).decodeToString())
        val vault = Vault(application)
        WifiApi(application).use { api ->
            val settings = enrollDevice(api, vault, fixture, initialPassword = fixture.getString("chiefPassword"))
            val token = checkNotNull(vault.session())
            val direct = DraftSync(application, api, vault, settings, token)
            refreshDevice(direct)
            val permit = checkNotNull(direct.savedPermit())
            val store = direct.store(permit.author)
            val previous = checkNotNull(store.use { it.drafts().cursor("regular") })
            val ids = List(2) { UUID.randomUUID().toString() }
            ids.forEachIndexed { index, id ->
                store.saveDraft(DraftEdit(id, 0, null, DraftSpec("T13 draft $index", "")), permit) {
                    permitClock(application)
                }
            }
            val originals = store.use { it.drafts().pending(2) }
            assertEquals(2, originals.size)
            application.filesDir.resolve("t13-originals").writeText(originals.sortedBy { it.eventId }.joinToString("\n") {
                assertEquals(permit.author, JSONObject(it.original).getString("authorId"))
                "${it.eventId}|${permit.author}|${sourceChecksum(it.original)}"
            })
            val proxy = settings.copy(origin = "https://10.0.2.2:3444")
            val sync = DraftSync(application, api, vault, proxy, token)
            suspend fun probe() = api.request(proxy.origin, "/__pull_probe")
            suspend fun verifyRoom(cursor: String, drafts: List<ConfirmedDraft>) = store.use { db ->
                assertEquals(cursor, db.drafts().cursor("regular"))
                assertEquals(drafts.sortedBy { it.id }, db.drafts().confirmed().sortedBy { it.id })
                for (original in originals) {
                    assertEquals(original, db.drafts().original(original.eventId))
                    assertEquals("applied", db.drafts().outbox(original.eventId)?.processing)
                }
            }

            val failure = runCatching { refreshDevice(sync) }.exceptionOrNull()
            assertTrue("Expected truncated HTTPS body, got $failure", failure is java.net.ProtocolException &&
                failure.message == "unexpected end of stream")
            val interrupted = probe()
            assertEquals(0, interrupted.getJSONArray("regularAcks").length())
            val first = interrupted.getJSONArray("pulls").objects().single()
            assertEquals("/api/v1/sync/regular?cursor=$previous", first.getString("path"))
            val batch = SyncPackage(first.getJSONObject("packet"), "regular")
            val drafts = batch.drafts(permit.author)
            assertTrue(!batch.more && batch.cursor != previous)
            assertEquals(ids.sorted(), drafts.map { it.id }.sorted())
            assertTrue(drafts.all { it.revision == 1 })
            verifyRoom(previous, emptyList())

            val recovery = async(Dispatchers.IO) { refreshDevice(sync) }
            api.request(proxy.origin, "/__pull_ack")
            // Reopen Room while the proxy still holds the request upstream of PostgreSQL.
            try {
                verifyRoom(batch.cursor, drafts)
            } finally {
                api.request(proxy.origin, "/__pull_probe", "POST")
            }
            recovery.await()
            val recovered = probe()
            val pulls = recovered.getJSONArray("pulls")
            assertEquals(2, pulls.length())
            val retry = pulls.getJSONObject(1)
            assertEquals(first.getString("path"), retry.getString("path"))
            // asOf is sampled per request. Compare the entire stable payload.
            val complete = SyncPackage(retry.getJSONObject("packet"), "regular")
            assertEquals(batch.cursor, complete.cursor)
            assertEquals(batch.more, complete.more)
            assertEquals(drafts, complete.drafts(permit.author))
            assertEquals(canonicalOrderPlan(first.getJSONObject("packet").apply { remove("asOf") }),
                canonicalOrderPlan(retry.getJSONObject("packet").apply { remove("asOf") }))
            val ack = recovered.getJSONArray("regularAcks").objects().single()
            assertEquals(batch.cursor, ack.getString("cursor"))
            assertEquals(204, ack.getInt("status"))

            for (original in originals) {
                val receipt = api.request(proxy.origin, "/sync/events", "POST", token = token, rawBody = original.original)
                assertEquals(original.eventId, receipt.getString("eventId"))
                assertEquals("applied", receipt.getString("processingStatus"))
            }
            store.commitRegular(complete.cursor, complete.drafts(permit.author))
            val tail = SyncPackage(api.request(settings.origin, "/sync/regular?cursor=${batch.cursor}", token = token), "regular")
            assertTrue(!tail.more && tail.changes.isEmpty())
            assertEquals(batch.cursor, tail.cursor)
            verifyRoom(batch.cursor, drafts)
            assertEquals(1, probe().getJSONArray("regularAcks").length())
        }
    }

    // Each invocation reopens the T13 profile. The host checks PostgreSQL between processes.
    @Test fun regularAckRecovery() = runBlocking {
        val phase = InstrumentationRegistry.getArguments().getString("mfAckPhase")
        assumeNotNull(phase)
        val vault = Vault(application)
        val settings = checkNotNull(vault.settings()).copy(origin = "https://10.0.2.2:3444")
        awaitWifiServer(settings.origin)
        val manifest = application.filesDir.resolve("t13-originals")
        WifiApi(application).use { api ->
            val sync = DraftSync(application, api, vault, settings, checkNotNull(vault.session()))
            val permit = checkNotNull(sync.savedPermit())
            val store = sync.store(permit.author)
            val (previous, before) = store.use { db ->
                checkNotNull(db.drafts().cursor("regular")) to db.drafts().confirmed().sortedBy { it.id }
            }
            assertEquals(2, before.size)
            val target = before.first()
            val title = "T13 revision ${target.revision + 1}"
            if (phase != "retry") {
                val prior = store.draftViews().single { it.version.id == target.id }
                val edit = DraftEdit(target.id, target.revision, checkNotNull(prior.outbox).eventId, DraftSpec(title, ""))
                store.saveDraft(edit, permit) { permitClock(application) }
                val event = store.use { it.drafts().pending(2).single() }
                if (phase == "request") {
                    // The new revision exists only on this device. A missing receipt must leave
                    // it available both to normal delivery and to the author's private backup.
                    var missing = false
                    val decision = updatePreflight(application, settings, permit.author, "chief", sync::confirm) { path ->
                        assertEquals("/sync/events/${event.eventId}?original=sha256", path)
                        try {
                            api.request(settings.origin, path, token = checkNotNull(vault.session()))
                        } catch (error: ApiRejected) {
                            missing = error.status == 404
                            throw error
                        }
                    }
                    assertTrue(missing)
                    assertEquals(UpdateDeferral.Queue, decision)
                    store.use { db ->
                        assertTrue(db.drafts().pending(2).single() == event)
                        assertTrue(event in db.drafts().awaitingBackup(15))
                        assertEquals(DraftOutbox(event.eventId, "local", "pending"), db.drafts().outbox(event.eventId))
                        assertEquals(previous, db.drafts().cursor("regular"))
                    }
                }
                manifest.appendText("\n${event.eventId}|${permit.author}|${sourceChecksum(event.original)}")
            }
            api.request(settings.origin, "/__ack_phase/$phase", "POST")
            val lost = phase == "request" || phase == "response"
            if (lost) {
                val failure = runCatching { refreshDevice(sync) }.exceptionOrNull()
                assertTrue("Expected ACK transport failure", failure is IOException &&
                    failure !is ApiRejected && failure !is WifiUnavailable)
            } else refreshDevice(sync)

            val trace = api.request(settings.origin, "/__pull_probe")
            val pull = trace.getJSONArray("pulls").objects().single()
            assertEquals("/api/v1/sync/regular?cursor=$previous", pull.getString("path"))
            val batch = SyncPackage(pull.getJSONObject("packet"), "regular")
            assertFalse(batch.more)
            val ack = trace.getJSONArray("regularAcks").objects().single()
            assertEquals(batch.cursor, ack.getString("cursor"))
            assertEquals(if (lost) phase else "", ack.optString("dropped"))
            if (phase == "request") assertFalse(ack.has("status")) else assertEquals(204, ack.getInt("status"))

            val changes = batch.drafts(permit.author)
            val expected = if (phase == "retry") {
                assertTrue(changes.isEmpty())
                assertEquals(previous, batch.cursor)
                before
            } else {
                val updated = changes.single()
                assertTrue(previous != batch.cursor)
                assertEquals(target.id, updated.id)
                assertEquals(target.revision + 1, updated.revision)
                assertEquals(title, JSONObject(updated.json).getJSONObject("spec").getString("title"))
                listOf(updated, before.last())
            }
            store.use { db ->
                val dao = db.drafts()
                assertEquals(batch.cursor, dao.cursor("regular"))
                assertEquals(expected, dao.confirmed().sortedBy { it.id })
                for (line in manifest.readLines()) {
                    val (id, author, hash) = line.split('|')
                    val event = checkNotNull(dao.original(id))
                    assertEquals(permit.author, author)
                    assertEquals(id, JSONObject(event.original).getString("eventId"))
                    assertEquals(author, JSONObject(event.original).getString("authorId"))
                    assertEquals(hash, sourceChecksum(event.original))
                    assertEquals("applied", dao.outbox(id)?.processing)
                }
                assertEquals(0, dao.pendingCount())
            }
        }
    }

    @Test fun signedV3QueueSurvivesServerRollback() = runBlocking {
        val args = InstrumentationRegistry.getArguments()
        val phase = args.getString("mfRollbackPhase")
        assumeNotNull(phase) // The rollback runner invokes this test in two distinct app processes.
        val checkpoint = application.filesDir.resolve("mf-v3-rollback-checkpoint.json")
        val vault = Vault(application)
        WifiApi(application).use { api ->
            when (phase) {
                "reject" -> {
                    val fixture = JSONObject(Base64.decode(args.getString("mfRollbackFixture"), Base64.DEFAULT).decodeToString())
                    val settings = enrollDevice(api, vault, fixture)
                    val token = checkNotNull(vault.session())
                    val sync = DraftSync(application, api, vault, settings, token)
                    refreshDevice(sync)
                    val permit = checkNotNull(sync.savedPermit())
                    val store = sync.store(permit.author)
                    val draftId = UUID.randomUUID().toString()
                    val plan = JSONObject("""{
                        "source":{"type":"experimental"},
                        "requirements":{
                            "operations":[
                                {"stage":"Вход","critical":false,"requirements":"Тест"},
                                {"stage":"Проверка","critical":false,"requirements":"Тест"}
                            ],
                            "stageDependencies":[{"predecessor":"Вход","successor":"Проверка"}]
                        }
                    }""")
                    store.saveDraft(DraftEdit(draftId, 0, null, DraftSpec("Rollback test", "", orderPlan = canonicalOrderPlan(plan))), permit) {
                        permitClock(application)
                    }
                    val original = store.use { it.drafts().pending(1).single() }
                    val event = JSONObject(original.original)
                    assertEquals(3, event.getInt("envelopeVersion"))
                    assertEquals(permit.author, event.getString("authorId"))
                    assertEquals(settings.deviceId, event.getString("deviceId"))
                    val signature = event.getString("deviceSignature")
                    assertTrue(signature.isNotBlank())

                    val failure = runCatching { refreshDevice(sync) }.exceptionOrNull() as? ApiRejected
                    assertEquals(400, failure?.status)
                    assertEquals("invalid_request", failure?.code)
                    assertPendingRollback(store, original.eventId)
                    assertEquals(original, store.use { it.drafts().original(original.eventId) })
                    checkpoint.writeText(JSONObject().put("pid", Process.myPid())
                        .put("authorId", permit.author).put("deviceId", settings.deviceId)
                        .put("draftId", draftId).put("eventId", original.eventId)
                        .put("sha256", sourceChecksum(original.original)).put("signature", sourceChecksum(signature)).toString())
                }
                "resume" -> {
                    val saved = JSONObject(checkpoint.readText())
                    assertTrue("Restart must reopen Room in a different process", saved.getInt("pid") != Process.myPid())
                    val settings = checkNotNull(vault.settings())
                    awaitWifiServer(settings.origin)
                    val token = checkNotNull(vault.session())
                    val sync = DraftSync(application, api, vault, settings, token)
                    val author = saved.getString("authorId")
                    assertEquals(author, sync.savedPermit()?.author)
                    val store = sync.store(author)
                    val eventId = saved.getString("eventId")
                    assertPendingRollback(store, eventId)
                    val original = checkNotNull(store.use { it.drafts().original(eventId) })
                    val event = JSONObject(original.original)
                    assertEquals(author, event.getString("authorId"))
                    assertEquals(saved.getString("deviceId"), event.getString("deviceId"))
                    assertEquals(saved.getString("draftId"), event.getJSONObject("payload").getString("draftId"))
                    assertEquals(saved.getString("sha256"), sourceChecksum(original.original))
                    assertEquals(saved.getString("signature"), sourceChecksum(event.getString("deviceSignature")))

                    refreshDevice(sync)
                    val outbox = checkNotNull(store.use { it.drafts().outbox(eventId) })
                    assertEquals("received", outbox.delivery)
                    assertEquals("applied", outbox.processing)
                    assertEquals(0, store.use { it.drafts().pendingCount() })
                    assertEquals(original, store.use { it.drafts().original(eventId) })
                    assertEquals("Подтверждено сервером", store.draftViews().single().status)
                    val path = "/sync/events/$eventId"
                    val receipt = api.request(settings.origin, path, token = token)
                    assertEquals(eventId, receipt.getString("eventId"))
                    assertEquals("applied", receipt.getString("processingStatus"))
                    val replay = api.request(settings.origin, "/sync/events", "POST", token = token, rawBody = original.original)
                    assertEquals(canonicalOrderPlan(receipt), canonicalOrderPlan(replay))
                    assertEquals(eventId, outbox.backupId)
                    val archive = api.request(settings.origin, "/sync/private-backups/$eventId", token = token)
                    assertEquals(original.original, archive.getJSONArray("originals").getString(0))
                }
                else -> error("Unknown rollback test phase")
            }
        }
    }

    @Test fun retainedOriginal() = runBlocking<Unit> {
        val args = InstrumentationRegistry.getArguments()
        val phase = args.getString("retentionPhase")
        assumeNotNull(phase)
        val vault = Vault(application)
        val settings = checkNotNull(vault.settings())
        awaitWifiServer(settings.origin)
        WifiApi(application).use { api ->
            val request = QualityRequest { path, body, key, method ->
                api.request(settings.origin, path, method, body, checkNotNull(vault.session()), key)
            }
            if (phase == "stage") {
                stageSupplierOriginal(application, settings, request, checkNotNull(args.getString("workshop")),
                    checkNotNull(args.getString("warehousePassword"))) { login, password ->
                    vault.queueLogout(settings, checkNotNull(vault.session()))
                    loginDevice(api, vault, settings, login, password)
                }
            }
            checkRetainedOriginal(application, settings, request, checkNotNull(phase))
        }
    }

    @Test fun lostDeviceRecovery() = runBlocking<Unit> {
        val args = InstrumentationRegistry.getArguments()
        val phase = args.getString("lossPhase")
        assumeNotNull(phase)
        val fixture = JSONObject(Base64.decode(args.getString("lossFixture"), Base64.DEFAULT).decodeToString())
        val vault = Vault(application)
        awaitWifiServer(fixture.getString("origin"))
        WifiApi(application).use { api ->
            if (phase == "replace") {
                assertNull(vault.settings())
                val settings = enrollDevice(api, vault, fixture, "retention-ci")
                val other = deviceToken(api, settings, fixture.getString("login"), fixture.getString("chiefPassword"))
                val sync = DraftSync(application, api, vault, settings, checkNotNull(vault.session()))
                refreshDevice(sync)
                restoreInbound(api, settings, checkNotNull(vault.session()), other, sync, fixture)
            } else {
                val settings = checkNotNull(vault.settings())
                val token = checkNotNull(vault.session())
                val sync = DraftSync(application, api, vault, settings, token)
                when (phase) {
                    "stage" -> {
                        refreshDevice(sync)
                        stageLoss(application, api, settings, token, sync)
                    }
                    "revoke" -> revokeLostDevice(api, settings, token, fixture)
                    else -> error("Unknown loss phase")
                }
            }
        }
    }

    @Test fun interruptOriginalUpload() = runBlocking<Unit> {
        val caseId = InstrumentationRegistry.getArguments().getString("uploadCase")
        assumeNotNull(caseId)
        val fixture = JSONObject(instrumentation.context.assets.open("mf-c14-server.json").bufferedReader().use { it.readText() })
        val vault = Vault(application)
        WifiApi(application).use { api ->
            val settings = enrollDevice(api, vault, fixture, uploadLogin = "qa-ci")
            val token = checkNotNull(vault.session())
            val sync = DraftSync(application, api, vault, settings, token)
            refreshDevice(sync)
            val author = checkNotNull(sync.savedPermit()).author
            val uploads = OriginalUploads(application, settings, author, "qa", checkNotNull(caseId))
            val picked = File(application.cacheDir, "automatic.txt")
            picked.writeText("a".repeat(262144) + "b")
            val id = uploads.stage(Uri.fromFile(picked), emptyList())
            check(picked.delete())
            val wrong = OriginalUploads(application, settings, author, "supplier", caseId)
            picked.writeText("wrong source")
            val other = wrong.stage(Uri.fromFile(picked), emptyList())
            check(picked.delete())
            val failure = runCatching {
                uploads.resume(id, QualityRequest { path, body, key, method ->
                    val reply = api.request(settings.origin, path, method, body, token, key)
                    if (path.endsWith("/parts/0")) {
                        switchWifi(false)
                        awaitWifi(false)
                    }
                    reply
                })
            }.exceptionOrNull()
            assertTrue("Expected Wi-Fi loss: $failure", failure is WifiUnavailable)
            QueueDeliveryWorker.schedule(application)
            File(application.filesDir, "upload-ready").writeText("$id|$other|$author|${settings.deviceId}|${Process.myPid()}")
            // The host checks SQL and kills this process while the original is pending.
            kotlinx.coroutines.awaitCancellation()
        }
    }

    @Test fun inboundDuringUpload() = runBlocking<Unit> {
        val args = InstrumentationRegistry.getArguments()
        val caseId = args.getString("priorityCase")
        assumeNotNull(caseId)
        val fixture = JSONObject(instrumentation.context.assets.open("mf-c14-server.json").bufferedReader().use { it.readText() })
        val vault = Vault(application)
        WifiApi(application).use { api ->
            val settings = enrollDevice(api, vault, fixture, uploadLogin = "warehouse-ci").copy(origin = "https://10.0.2.2:3444")
            vault.saveSettings(settings)
            val token = checkNotNull(vault.session())
            val sync = DraftSync(application, api, vault, settings, token)
            refreshDevice(sync)
            val permit = checkNotNull(sync.savedPermit())
            val store = sync.store(permit.author)
            fun uuid() = UUID.randomUUID().toString()
            suspend fun enqueue(code: String): String {
                val receipt = InboundReceipt(uuid(), uuid(), checkNotNull(args.getString("item")), code, null,
                    "CI", "CI", checkNotNull(args.getString("shelf")), "1", true,
                    Instant.ofEpochMilli(permit.issuedAt).toString(), null, null,
                    listOf(InboundPackage(uuid(), code, "Пакет", "1")), arrivalAtCapture = true)
                store.saveInbound(uuid(), receipt, permit) { permitClock(application) }
                return store.inboundViews().single().eventId
            }
            val uploads = OriginalUploads(application, settings, permit.author, "supplier", checkNotNull(caseId))
            val picked = File(application.cacheDir, "priority.txt")
            picked.writeText("a".repeat(262144) + "b")
            val id = uploads.stage(Uri.fromFile(picked), emptyList())
            check(picked.delete())
            val first = enqueue("A511-1")
            api.request(settings.origin, "/__priority/start")
            val transfer = async(Dispatchers.IO) { deliverUploads(application, vault, api) }
            api.request(settings.origin, "/__priority/held")
            assertFalse(transfer.isCompleted)
            withContext(Dispatchers.IO) {
                val competitor = async(start = CoroutineStart.UNDISPATCHED) {
                    uploads.resume(id, QualityRequest { _, _, _, _ -> error("Overlapping file requests") }, automatic = true)
                }
                assertFalse(competitor.isCompleted)
                competitor.cancel()
            }
            val confirmed = store.use {
                assertEquals("applied", it.drafts().outbox(first)?.processing)
                checkNotNull(it.profiles().get(permit.author)).confirmedJson
            }
            val stock = InventorySnapshot.from(JSONObject(confirmed).getJSONObject("inventory"))
            assertTrue(stock.movements.any { it.getString("eventId") == first })
            val second = enqueue("A511-2")
            sync.refresh(permit, reconnected = false, discardPermit = { error("permit changed") },
                publishAccess = { _, _ -> }, localChanged = {})
            assertEquals("applied", store.use { it.drafts().outbox(second)?.processing })
            val original = store.use { checkNotNull(it.drafts().original(second)).original }
            val replay = api.request(settings.origin, "/sync/events", "POST", token = token, rawBody = original)
            assertEquals("applied", replay.getString("processingStatus"))
            assertTrue(transfer.await())
            assertFalse(deliverUploads(application, vault, api))
            assertEquals("critical,event,event,manifest,0,critical,event,event,drop,event,critical,manifest,1,verify",
                api.request(settings.origin, "/__priority/end").getString("order"))
            assertFalse(vault.awaitingUpload(uploadOwner(settings, permit.author, "supplier"), id))
            assertEquals(262145L, checkNotNull(uploads.pending(emptyList())[id]).size)
            File(application.filesDir, "priority").writeText("$id|${permit.author}|${settings.deviceId}|$first|$second")
        }
    }

    private suspend fun enrollDevice(api: WifiApi, vault: Vault, fixture: JSONObject, uploadLogin: String? = null,
        initialPassword: String = UUID.randomUUID().toString(),
    ): ServerSettings {
        val origin = fixture.getString("origin")
        awaitWifiServer(origin)
        val organization = fixture.getString("organizationId")
        val login = uploadLogin ?: fixture.getString("login")
        val password = when (uploadLogin) {
            "qa-ci" -> fixture.getString("qaPassword")
            "warehouse-ci" -> fixture.getString("warehousePassword")
            "retention-ci" -> fixture.getString("warehousePassword")
            else -> initialPassword
        }
        val device = UUID.randomUUID().toString()
        val environment = api.request(origin, "/environment")
        val settings = ServerSettings(origin, environment.getString("environment"), environment.getString("instanceId"),
            organization, device)
        api.confirm(settings)
        val key = withContext(Dispatchers.IO) { DeviceIdentity.publicKey(device) }
        api.request(origin, "/devices", "POST", JSONObject().put("organizationId", organization).put("deviceId", device)
            .put("publicKey", key), idempotencyKey = UUID.randomUUID().toString())
        val office = Office(origin)
        office.request("/auth/login", JSONObject().put("organizationId", organization).put("login", fixture.getString("login"))
            .put("password", fixture.getString(if (uploadLogin != null) "chiefPassword" else "temporaryPassword")))
        if (uploadLogin == null) office.request("/auth/password", JSONObject().put("newPassword", password))
        office.request("/devices/$device/decision", JSONObject().put("status", "approved").put("reason", "Rollback test"))
        loginDevice(api, vault, settings, login, password)
        return settings
    }

    @Test fun personalVersionAck() = runBlocking {
        val args = InstrumentationRegistry.getArguments()
        val encoded = args.getString("mfVersionAck")
        assumeNotNull(encoded)
        val data = JSONObject(String(Base64.decode(checkNotNull(encoded), Base64.DEFAULT), Charsets.UTF_8))
        val phase = args.getString("phase")
        val author = data.getString("author")
        val operation = data.getString("operationId")
        val address = "version-acks"
        val vault = Vault(application)
        val origin = data.getString("origin")
        val ui = QueueDeviceUi(instrumentation.uiAutomation, application.packageName)
        ui.awaitTestServer(application, origin)
        WifiApi(application).use { api ->
            val env = api.request(origin, "/environment")
            val settings = ServerSettings(origin, "test", env.getString("instanceId"), data.getString("org"), data.getString("device"))
            fun saved() = vault.criticalStart(settings, author, address)?.optJSONObject(operation)
            if (phase == "other" || phase == "retry") assertEquals(data.getString("hash"), sourceChecksum(checkNotNull(saved()).getString("pending")))
            val login = when (phase) {
                "watch", "other", "blocked", "close", "retryClose" -> "test-supervisor"
                "quality" -> "test-mixqa"
                else -> "test-operator"
            }
            loginDevice(api, vault, settings, login, data.getString("password"))
            ActivityScenario.launch(MainActivity::class.java).use {
                with(ui) {
                    val open = "Версии ПЗ · Учебный замес"
                    if (phase == "quality") {
                        press("Производственный контроль")
                        awaitContaining("Партия LIVE")
                        awaitContaining("Версия ПЗ " + data.getString("effective"))
                        awaitContaining("г/см³ · Соответствует")
                        type("Основание решения", "Плотность проверена")
                        press("Допустить")
                        press("Подтвердить решение")
                        awaitContaining("Решение подтверждено сервером")
                        return@with
                    }
                    if (phase == "observe") {
                        awaitContaining("Дождитесь решения перед продолжением.")
                        awaitContaining("Некритическая ошибка. Разрешён только текущий цикл.")
                        assertMissing("Дождитесь решения перед продолжением.", substring = true)
                        return@with
                    }
                    if (phase in listOf("cache", "watch", "resume")) {
                        val address = submissionAddress(operation, data.getString("versionId"), data.getString("startId"))
                        fun record() = vault.criticalStart(settings, author, address)
                        val stop = "Безопасно остановите работу и изолируйте замес."
                        val initial = record()?.optJSONObject("pending")
                        val action = "На проверку · Учебный замес"
                        if (phase != "cache") awaitContaining(stop)
                        else awaitContaining("Некритическая ошибка. Разрешён только текущий цикл.")
                        press("Очередь участка")
                        if (phase == "cache") {
                            assertNull(initial)
                            press(action)
                            press("Передать весь замес на проверку")
                            await("Тест потери связи")
                            val pending = checkNotNull(record()).getJSONObject("pending")
                            val event = JSONObject(JSONObject(pending.getString("body")).getString("signedOriginal"))
                            assertEquals(pending.getString("key"), event.getString("eventId"))
                            assertEquals(author, event.getString("authorId"))
                            assertEquals(settings.deviceId, event.getString("deviceId"))
                            awaitContaining(stop)
                            assertMissing("Разрешён только текущий цикл.", substring = true)
                            try {
                                wifi(false)
                                awaitWifi(false)
                                awaitContaining("Очередь участка доступна при подключении к серверу по Wi-Fi.")
                                awaitContaining(stop)
                                assertMissing("Разрешён только текущий цикл.", substring = true)
                                assertEquals(pending.toString(), record()?.optJSONObject("pending").toString())
                            } finally {
                                wifi(true)
                                awaitWifiServer(origin)
                            }
                            await("Учебный замес")
                            awaitContaining(stop)
                        } else if (phase == "watch") {
                            await("Учебный замес")
                            assertMissing(action)
                            assertEquals(checkNotNull(initial).toString(), record()?.optJSONObject("pending").toString())
                        } else {
                            await(action)
                            press("Измерение · Учебный замес")
                            await("Ошибка версии. Новое измерение запрещено.")
                            assertMissing("Отправить измерение")
                            press("Закрыть")
                            repeat(4) { attempt ->
                                press(action)
                                await("Повторить исходный запрос")
                                assertMissing("Передать весь замес на проверку")
                                press("Повторить исходный запрос")
                                if (attempt < 3) {
                                    await(if (attempt == 0) "Нет квитанции. Откройте передачу снова по Wi-Fi."
                                        else "Квитанция относится к другой передаче. Откройте передачу снова по Wi-Fi.")
                                    assertEquals(checkNotNull(initial).toString(), record()?.optJSONObject("pending").toString())
                                } else awaitContaining("Передача сохранена как конфликт при запрете работы.")
                            }
                            val rejected = checkNotNull(record())
                            assertFalse(rejected.has("pending"))
                            val original = rejected.getJSONArray("rejected").objects().single()
                            assertEquals(checkNotNull(initial).getString("body"), original.getString("body"))
                            assertEquals(initial.getString("key"), original.getString("key"))
                            assertEquals("late_mixing_submission", original.getString("code"))
                            assertEquals(initial.getString("key"), original.getJSONObject("receipt").getString("eventId"))
                        }
                        return@with
                    }
                    press("Очередь участка")
                    if (phase == "blocked" || phase == "close") {
                        reviewTransition(data, phase == "blocked")
                    } else if (phase == "retryClose") {
                        press("Повторить исходное закрытие")
                        awaitContaining("Приход подтверждён сервером")
                    } else if (phase == "other") {
                        await("Учебный замес")
                        assertMissing(open)
                        assertMissing("Мои подтверждения версий")
                        assertMissing("Повторить подписанный оригинал")
                        assertEquals(data.getString("hash"), sourceChecksum(checkNotNull(saved()).getString("pending")))
                    } else if (phase == "apply") {
                        awaitContaining("Некритическая ошибка. Разрешён только текущий цикл. Новые циклы запрещены.")
                        press(open)
                        awaitContaining("Исправление некритической ошибки")
                        type("Причина подтверждения", "Проверена новая цель")
                        type("Что уже выполнено", "Измерены четыре показателя и масса, сверены остатки")
                        press("Лично подписать и применить новую цель к этому замесу")
                        awaitContaining("Версия применена сервером.")
                        val record = checkNotNull(saved()).getJSONArray("records").objects().single()
                        val body = record.getString("body")
                        assertEquals(APPLY_VERSION, JSONObject(body).getString("type"))
                        verifyAckReceipt(body, record.getJSONObject("receipt"))
                        press("Закрыть")
                        measureAndSubmit(data.getString("effective"))
                    } else if (phase == "lost") {
                        press(open)
                        awaitContaining("Цель изменена. Нужен новый фактический замер вязкости.")
                        press("Закрыть")
                        assertNull(saved())
                        val handoff = submissionAddress(operation, data.getString("versionId"), data.getString("startId"))
                        assertNull(vault.criticalStart(settings, author, handoff))
                        val token = checkNotNull(vault.session())
                        val pending = JSONObject().put("pending", JSONObject().put("key", "synthetic"))
                        vault.saveCriticalStart(settings, token, author, handoff, pending)
                        press(open)
                        awaitContaining("Передача замеса уже сохранена")
                        assertNull(saved())
                        assertEquals(pending.toString(), vault.criticalStart(settings, author, handoff).toString())
                        vault.saveCriticalStart(settings, token, author, handoff, JSONObject())
                        press(open)
                        type("Причина подтверждения", "Изучена новая цель")
                        type("Что уже выполнено", "Замес измерен на Android")
                        press("Подтверждаю лично и подписываю")
                        awaitContaining("Нет подтверждённого ответа")
                        val body = checkNotNull(saved()).getString("pending")
                        assertTrue(body.fitsSyncEnvelope())
                        assertEquals(data.getString("versionId"), JSONObject(body).getString("versionId"))
                        val limit = "я".repeat(24 * 1024)
                        assertTrue(limit.fitsSyncEnvelope())
                        assertFalse((limit + "a").fitsSyncEnvelope())
                    } else {
                        press("Мои подтверждения версий")
                        val event = JSONObject(checkNotNull(saved()).getString("pending"))
                        press("Открыть оригинал · ${event.getString("occurredAt")} · ${event.getString("eventId")}")
                        awaitContaining("Ожидает квитанции")
                        press("Повторить подписанный оригинал")
                        awaitContaining("Сохранено сервером. Версия не применена.")
                        val journal = checkNotNull(saved())
                        assertFalse(journal.has("pending"))
                        val record = journal.getJSONArray("records").objects().single()
                        val body = record.getString("body")
                        assertEquals(data.getString("hash"), sourceChecksum(body))
                        val receipt = record.getJSONObject("receipt")
                        verifyAckReceipt(body, receipt)
                        assertTrue(runCatching { verifyAckReceipt(body + " ", receipt) }.isFailure)
                    }
                }
            }
        }
    }

    @Test fun signedReserveFlow() = runBlocking {
        val args = InstrumentationRegistry.getArguments()
        val encoded = args.getString("mfReserve")
        assumeNotNull(encoded)
        val fixture = JSONObject(String(Base64.decode(checkNotNull(encoded), Base64.DEFAULT), Charsets.UTF_8))
        val phase = args.getString("phase")
        val origin = fixture.getString("origin")
        val org = fixture.getString("org")
        val device = fixture.getString("device")
        val vault = Vault(application)
        val ui = QueueDeviceUi(instrumentation.uiAutomation, application.packageName)
        ui.awaitTestServer(application, origin)
        WifiApi(application).use { api ->
            val env = api.request(origin, "/environment")
            val settings = ServerSettings(origin, "test", env.getString("instanceId"), org, device)
            if (phase == "register") {
                api.request(origin, "/devices", "POST", JSONObject().put("organizationId", org)
                    .put("deviceId", device).put("publicKey", DeviceIdentity.publicKey(device)),
                    idempotencyKey = UUID.randomUUID().toString())
                return@use
            }
            val operator = phase != "master"
            val store = ProfileStore(application, vault, settings, fixture.getString("author"))
            suspend fun original() = store.use { it.drafts().reserveOriginals().single() }
            val saved = application.filesDir.resolve("reserve.sha256")
            if (phase != "capture") assertEquals(saved.readText(), sourceChecksum(original().original))
            if (phase == "role" || phase == "revoked") {
                val row = original()
                val token = checkNotNull(vault.session())
                suspend fun denied(session: String, status: Int) {
                    val failure = runCatching {
                        api.request(origin, "/sync/events", "POST", token = session, rawBody = row.original)
                    }.exceptionOrNull()
                    check(failure is ApiRejected)
                    assertEquals(status, failure.status)
                    assertEquals(if (status == 403) "permission_denied" else "authentication_required", failure.code)
                }
                if (phase == "role") {
                    denied(token, 403)
                    api.request(origin, "/auth/logout", "POST", token = token)
                    denied(token, 401)
                    loginDevice(api, vault, settings, "test-teammate", fixture.getString("password"))
                    denied(checkNotNull(vault.session()), 403)
                } else denied(token, 401)
                assertEquals(row.original, original().original)
                val status = store.use { checkNotNull(it.drafts().outbox(row.eventId)) }
                assertEquals("received", status.delivery)
                assertEquals("conflict", status.processing)
                return@use
            }
            val login = if (operator) "test-operator" else "test-supervisor"
            loginDevice(api, vault, settings, login, fixture.getString("password"))
            if (phase == "lost" || phase == "retry") {
                val operation = fixture.getString("operationId")
                val batch = api.request(origin, "/operations/$operation/measurements", token = vault.session())
                assertEquals(fixture.getString("versionId"), batch.getString("versionId"))
                assertEquals(fixture.getString("startId"), batch.getString("startAuthorizationId"))
                val event = JSONObject(original().original)
                assertEquals(batch.getString("versionId"), event.getString("versionId"))
                assertEquals(batch.getString("startAuthorizationId"), event.getString("startAuthorizationId"))
                val sync = DraftSync(application, api, vault, settings, checkNotNull(vault.session()))
                val id = original().eventId
                try {
                    sync.refresh(null, true, {}, { profile, _ -> assertEquals("operator", profile.role) }, {})
                    check(phase == "retry")
                } catch (error: IOException) {
                    if (phase != "lost" || error is ApiRejected || error is SSLException) throw error
                }
                val status = store.use { checkNotNull(it.drafts().outbox(id)) }
                assertEquals(if (phase == "lost") "pending" else "conflict", status.processing)
                assertEquals(saved.readText(), sourceChecksum(original().original))
                if (phase == "retry") {
                    assertEquals("received", status.delivery)
                    val receipt = api.request(origin, "/sync/events/$id?original=sha256", token = vault.session())
                    assertEquals(originalFingerprint(id, original().original, store.employeeId, device), receipt.getString("originalSha256"))
                }
                return@use
            }
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                lateinit var model: FoundationModel
                scenario.onActivity { model = ViewModelProvider(it)[FoundationModel::class.java] }
                with(ui) {
                    press(if (operator) "Отложенный расход" else "Сверка резерва")
                    press(fixture.getString("option"))
                    try {
                        if (operator) {
                            val basis = model.reserveOptions().single()
                            assertEquals("15", basis.pack.quantity)
                            assertEquals("17", basis.physical)
                            wifi(false)
                            withTimeout(40_000) {
                                while (true) {
                                    try { api.confirm(settings) } catch (_: WifiUnavailable) { break }
                                    catch (failure: IOException) { if (failure is SSLException || failure is ApiRejected) throw failure }
                                    delay(100)
                                }
                            }
                            val excess = ReserveInput(basis, remaining = "1", amount = "16", reason = "")
                            val failure = runCatching { model.recordReserve(excess) }.exceptionOrNull()
                            assertTrue(failure is IllegalArgumentException)
                            assertTrue(store.use { it.drafts().reserveOriginals().isEmpty() })
                            type("Израсходовано", "1")
                        } else type("Проверки и причина", "Checked package and logs")
                        type("Фактический остаток", "16")
                        press(if (operator) "Подписать расход в очередь" else "Подписать замер по Wi-Fi")
                        await("Оригинал сохранён на устройстве")
                        if (operator) {
                            val row = original()
                            saved.writeText(sourceChecksum(row.original))
                            assertEquals("pending", store.use { it.drafts().outbox(row.eventId)?.processing })
                        } else {
                            assertMissing("Конфликт · расход не проведён", substring = true)
                            withTimeout(40_000) {
                                while (model.reserveRecords().single().label.startsWith("Нет квитанции")) delay(100)
                            }
                            assertTrue(model.reserveRecords().single().label.startsWith("Документ принят"))
                        }
                    } finally { if (operator) wifi(true) }
                }
            }
        }
        Unit
    }

    private suspend fun deviceToken(api: WifiApi, settings: ServerSettings, login: String, password: String): String {
        val origin = settings.origin
        val device = settings.deviceId
        val organization = settings.organizationId
        val challenge = api.request(origin, "/devices/$device/challenge", "POST")
        val signature = withContext(Dispatchers.IO) { DeviceIdentity.sign(device, challenge.getString("nonce")) }
        val session = api.request(origin, "/auth/login", "POST", JSONObject().put("organizationId", organization)
            .put("login", login).put("password", password).put("deviceId", device).put("deviceSignature", signature)
            .put("challengeId", challenge.getString("challengeId")))
        return session.getString("sessionToken")
    }

    private suspend fun loginDevice(api: WifiApi, vault: Vault, settings: ServerSettings, login: String, password: String) {
        val token = deviceToken(api, settings, login, password)
        withContext(Dispatchers.IO) {
            vault.saveSettings(settings)
            vault.saveSession(token)
        }
    }

    @Test fun originalSessionIsolation() = runBlocking {
        val caseId = InstrumentationRegistry.getArguments().getString("uploadCase")
        assumeNotNull(caseId)
        val fixture = JSONObject(instrumentation.context.assets.open("mf-c14-server.json").bufferedReader().use { it.readText() })
        val vault = Vault(application)
        val settings = checkNotNull(vault.settings())
        WifiApi(application).use { api ->
            fun sync() = DraftSync(application, api, vault, settings, checkNotNull(vault.session()))
            val author = checkNotNull(sync().savedPermit()).author
            val uploads = OriginalUploads(application, settings, author, "qa", checkNotNull(caseId))
            val picked = File(application.cacheDir, "held.txt")
            picked.writeText("must remain local")
            val id = uploads.stage(Uri.fromFile(picked), emptyList())
            check(picked.delete())
            suspend fun denied() {
                val failure = runCatching { deliverUploads(application, vault, api) }.exceptionOrNull()
                assertEquals(401, (failure as? ApiRejected)?.status)
            }
            denied() // Host expired the server session, preserving the local permit.
            vault.queueLogout(settings, checkNotNull(vault.session()))
            assertFalse(deliverUploads(application, vault, api))
            val chief = fixture.getString("login")
            val password = fixture.getString("chiefPassword")
            loginDevice(api, vault, settings, chief, password)
            refreshDevice(sync())
            assertTrue(checkNotNull(sync().savedPermit()).author != author)
            assertFalse(deliverUploads(application, vault, api))
            vault.queueLogout(settings, checkNotNull(vault.session()))
            loginDevice(api, vault, settings, "qa-ci", fixture.getString("qaPassword"))
            refreshDevice(sync())
            val permit = checkNotNull(sync().savedPermit())
            assertEquals(author, permit.author)
            vault.invalidatePermit(checkNotNull(vault.session()), permit.id)
            assertFalse(deliverUploads(application, vault, api))
            refreshDevice(sync())
            val office = Office(settings.origin)
            office.request("/auth/login", JSONObject().put("organizationId", settings.organizationId)
                .put("login", chief).put("password", password))
            office.request("/employees/$author", JSONObject().put("role", "warehouse"), method = "PATCH")
            assertFalse(deliverUploads(application, vault, api))
            office.request("/devices/${settings.deviceId}/decision", JSONObject().put("status", "revoked").put("reason", "Android CI"))
            denied()
            assertTrue(id in uploads.pending(emptyList()))
            File(application.filesDir, "held-id").writeText(id.toString())
        }
    }

    private suspend fun refreshDevice(sync: DraftSync) =
        sync.refresh(sync.savedPermit(), reconnected = true, discardPermit = { error("Unexpected permit change") },
            publishAccess = { _, _ -> }, localChanged = {})

    private suspend fun assertPendingRollback(store: ProfileStore, eventId: String) {
        val (outbox, pending) = store.use { it.drafts().outbox(eventId) to it.drafts().pending(1).map(DraftOriginal::eventId) }
        assertEquals(DraftOutbox(eventId, "queued", "pending"), outbox)
        assertEquals(listOf(eventId), pending)
        assertEquals("Ожидает отправки", store.draftViews().single().status)
    }

    @Test fun livePersonalMarkAndMissedRemoval() {
        val encoded = InstrumentationRegistry.getArguments().getString("mfAssignment")
        assumeNotNull(encoded)
        val fixture = JSONObject(String(Base64.decode(checkNotNull(encoded), Base64.DEFAULT), Charsets.UTF_8))
        val app = application
        val ui = QueueDeviceUi(instrumentation.uiAutomation, app.packageName)
        val vault = Vault(app)
        val saved = checkNotNull(vault.settings())
        val direct = saved.copy(origin = fixture.getString("origin"))
        val office = Office(direct.origin)
        val operation = fixture.getString("operation")
        val password = fixture.getString("password")
        val stage = fixture.getString("stage")
        val action = "Параметры запуска · $stage"
        val store = ViewModelStore()
        suspend fun create(factory: SignalModel) = withContext(Dispatchers.Main) {
            ViewModelProvider(store, factory)[FoundationModel::class.java]
        }
        suspend fun replace(revision: Int, employee: String) {
            office.request("/operations/$operation/assignment", JSONObject()
                .put("baseRevision", revision).put("employeeId", fixture.getString(employee)), method = "PATCH")
        }
        runBlocking {
            try {
                WifiApi(app).use { api ->
                    val master = FoundationSession(app, api, vault)
                    master.restore()
                    master.logout(saved) {}
                }
                vault.saveSettings(direct)
                office.request("/auth/login", JSONObject().put("organizationId", direct.organizationId)
                    .put("login", "queue-chief").put("password", password))
                val watched = SignalModel(app)
                val model = create(watched)
                withTimeout(45_000) {
                    model.state.first { !it.busy && it.page == Page.Device }
                    withContext(Dispatchers.Main) { model.login("queue-b", password) }
                    watched.connected.await()
                    model.state.first { it.receiptNetwork != null && it.profile?.assignmentIds == emptySet<String>() }
                    withContext(Dispatchers.Main) { model.openWorkshopQueue() }
                }
                ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
                    scenario.onActivity { activity ->
                        activity.setContent {
                            val state = model.state.collectAsStateWithLifecycle().value
                            Column(Modifier.verticalScroll(rememberScrollState())) {
                                WorkshopQueueScreen(state.profile, model.queueNetworkChanges, start = model::workshopCriticalStart,
                                    pollMillis = 300_000, read = model::readWorkshopQueue)
                            }
                        }
                    }
                    ui.await(stage)
                    replace(1, "second")
                    withTimeout(30_000) { assertEquals(SyncSignal.Critical, watched.frame.await()) }
                    assertEquals(emptySet<String>(), model.state.value.profile?.assignmentIds)
                    ui.assertMissing("Назначено вам")
                    ui.assertMissing(action)
                    watched.releaseCritical.complete(Unit)
                    withTimeout(30_000) { model.state.first { it.profile?.assignmentIds == setOf(operation) } }
                    ui.await("Назначено вам")
                    ui.await(action)
                    replace(2, "first")
                    withTimeout(30_000) {
                        assertEquals(SyncSignal.Critical, watched.nextFrame.await())
                        model.state.first { it.profile?.assignmentIds == emptySet<String>() }
                    }
                    ui.awaitGone(action)
                    ui.await(stage)
                    ui.assertMissing("Назначено вам")
                    ui.assertMissing(action)
                    replace(3, "second")
                    withTimeout(30_000) { model.state.first { it.profile?.assignmentIds == setOf(operation) } }
                    ui.await(action)
                }
                withContext(Dispatchers.Main) { store.clear() }
                replace(4, "first")
                val restored = create(SignalModel(app))
                withTimeout(45_000) {
                    restored.state.first { it.receiptNetwork != null && it.profile?.assignmentIds == emptySet<String>() }
                    withContext(Dispatchers.Main) { restored.openWorkshopQueue() }
                    val row = restored.readWorkshopQueue(fixture.getString("source")).operations.single { it.operationId == operation }
                    assertEquals(false, row.assignedToMe)
                }
            } finally {
                withContext(Dispatchers.Main) { store.clear() }
                vault.saveSettings(saved)
            }
        }
    }

    @Test fun delayedDispatch() {
        val args = InstrumentationRegistry.getArguments()
        assumeNotNull(args.getString("mfDelayed"))
        val vault = Vault(application)
        val saved = checkNotNull(vault.settings())
        val settings = saved.copy(origin = checkNotNull(args.getString("mfDirect")))
        val token = checkNotNull(vault.session())
        val store = ViewModelStore()
        val factory = SignalModel(application)
        fun arg(name: String) = checkNotNull(args.getString(name))
        val applied = arg("mfApplied")
        val conflict = arg("mfConflict")
        val missed = arg("mfMissed")
        val live = arg("mfPhase") == "live"
        runBlocking {
            try {
                vault.saveSettings(settings)
                WifiApi(application).use { api ->
                    val queue = loadTransferReceipts(api, settings, token)
                    val template = queue.transfers.single { it.id == arg("mfTemplate") }
                    val place = queue.locations.single { it.workshopId == template.workshopId && it.code == "Android mix" }
                    suspend fun waitForDispatch(key: String, dependency: String) {
                        val transfer = template.copy(eventId = dependency,
                            id = if (key == applied) arg("mfDelayed") else UUID.randomUUID().toString())
                        assertEquals("waiting_dependency", sendTransferReceipt(api, settings, token,
                            TransferReceiptCommand(transfer, place, key)))
                    }
                    if (live) {
                        waitForDispatch(applied, arg("mfDependency"))
                        waitForDispatch(conflict, arg("mfDependency"))
                    }
                    val model = withContext(Dispatchers.Main) {
                        ViewModelProvider(store, factory)[FoundationModel::class.java]
                    }
                    withTimeout(60_000) {
                        if (live) {
                            factory.connected.await()
                            model.state.first { ui -> ui.receiptNetwork != null &&
                                ui.transferStatuses.filter { it.state == "waiting_dependency" }.map { it.eventId }.toSet() ==
                                setOf(applied, conflict) }
                            // The host imports the first dependency only after this third POST.
                            waitForDispatch(missed, arg("mfLate"))
                            assertEquals(SyncSignal.Receipt, factory.frame.await())
                        }
                        val state = model.state.first { ui ->
                            val rows = ui.transferStatuses.associateBy { it.eventId }
                            rows[applied]?.state == "applied" && rows[conflict]?.state == "conflict" &&
                                rows[missed]?.state == (if (live) "waiting_dependency" else "conflict")
                        }
                        assertEquals("transfer_mismatch", state.transferStatuses.single { it.eventId == conflict }.reason)
                        if (live) {
                            try {
                                switchWifi(false)
                                awaitWifi(false)
                                val stale = model.state.first { it.syncError != null }
                                assertEquals(state.transferStatuses, stale.transferStatuses)
                            } finally {
                                switchWifi(true)
                                awaitWifiServer(settings.origin)
                            }
                        }
                    }
                }
            } finally {
                withContext(Dispatchers.Main) { store.clear() }
                vault.saveSettings(saved)
            }
        }
    }
    private fun switchWifi(enabled: Boolean) {
        val action = if (enabled) "enable" else "disable"
        val command = instrumentation.uiAutomation.executeShellCommand("svc wifi $action")
        ParcelFileDescriptor.AutoCloseInputStream(command).use { it.readBytes() }
    }

    @Suppress("DEPRECATION")
    private suspend fun awaitWifi(enabled: Boolean) = withTimeout(30_000) {
        val connectivity = application.getSystemService(ConnectivityManager::class.java)
        while (connectivity.allNetworks.any {
                connectivity.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
            } != enabled) delay(250)
    }

    private suspend fun awaitWifiServer(origin: String) = withTimeout(60_000) {
        awaitWifi(true)
        WifiApi(application).use { api ->
            while (true) {
                try {
                    assertEquals("test", api.request(origin, "/environment").getString("environment"))
                    return@withTimeout
                } catch (error: IOException) {
                    if (error is SSLException || error is ApiRejected) throw error
                    delay(250) // NetworkCapabilities can appear before the route to the test server works.
                }
            }
        }
    }

    private suspend fun verifyQualitySignal(
        model: FoundationModel, watched: SignalModel, qa: Office, before: JSONObject, version: JSONObject,
        step: (String) -> Unit,
    ) = withTimeout(30_000) {
        step("assign")
        val positions = before.getJSONArray("positions").objects()
        val lot = positions.first().getString("lotId")
        val initial = checkNotNull(model.state.value.inventory)
        assertEquals(listOf("1.5", "2"), initial.positions.map { it.getString("availableQuantity") })
        val assigned = qa.request("/incoming-quality/lots/$lot/assign", JSONObject().put("versionId", version.getString("versionId"))
            .put("reason", "CI synthetic reassessment"), expected = 201)
        step("assigned-201-await-frame")
        assertEquals(SyncSignal.Critical, watched.frame.await())
        assertEquals(initial.asOf, model.state.value.inventory?.asOf)
        withInventorySync {
            watched.releaseCritical.complete(Unit)
            step("released-await-invalidation")
            val pending = model.state.first { it.inventoryPending }
            assertEquals(initial.asOf, pending.inventory?.asOf)
        }
        step("released-await-inventory")
        val fresh = checkNotNull(model.state.first { state ->
            !state.inventoryPending && state.inventory?.positions?.count { it.optString("qualityReason") == "incoming_pending" } == 2
        }.inventory)
        assertTrue(fresh.asOf > initial.asOf)
        assertEquals(positions.map { it.getString("positionId") }, fresh.positions.map { it.getString("positionId") })
        assertEquals(listOf("1.5", "2"), fresh.positions.map { it.getString("physicalQuantity") })
        assertTrue(fresh.positions.all { it.getString("qualityState") == "unknown" && it.getString("availableQuantity") == "0" })
        assertEquals(2, fresh.movements.size)
        assigned.getString("caseId")
    }

    private suspend fun recordMissedRestriction(qa: Office, caseId: String, at: String) {
        val field = "Synthetic observation"
        val payload = JSONObject().put("number", "ANDROID-QA-MISSED").put("inspectedOn", at.take(10))
            .put("expectedAttempt", 0).put("conclusion", "negative").put("reason", "CI synthetic")
            .put("observations", JSONArray(listOf(JSONObject().put("field", field).put("value", "CI").put("observedAt", at))))
            .put("results", JSONArray(listOf(JSONObject().put("field", field).put("result", "does_not_conform"))))
        qa.request("/incoming-quality/cases/$caseId/reports", payload, expected = 201)
    }

    internal class Office(private val origin: String) {
        private var cookie: String? = null
        private var csrf: String? = null

        suspend fun request(path: String, body: JSONObject? = null, expected: Int = 200, method: String = "POST") =
            withContext(Dispatchers.IO) {
            val connection = URI("$origin/api/v1$path").toURL().openConnection() as HttpsURLConnection
            try {
                connection.connectTimeout = 5_000
                connection.readTimeout = 5_000
                connection.instanceFollowRedirects = false
                connection.setRequestProperty("Origin", origin)
                connection.setRequestProperty("X-MF-Draft-Plan", orderDraftEnvelope.toString())
                cookie?.let { connection.setRequestProperty("Cookie", it) }
                csrf?.let { connection.setRequestProperty("X-CSRF-Token", it) }
                if (body != null) {
                    connection.requestMethod = method
                    connection.setRequestProperty("Content-Type", "application/json")
                    connection.setRequestProperty("Idempotency-Key", UUID.randomUUID().toString())
                    connection.doOutput = true
                    connection.outputStream.use { it.write(body.toString().toByteArray()) }
                }
                assertEquals("Request $path", expected, connection.responseCode)
                connection.getHeaderField("Set-Cookie")?.let { cookie = it.substringBefore(';') }
                val stream = if (expected >= 400) connection.errorStream else connection.inputStream
                JSONObject(stream.bufferedReader().use { it.readText() }).also { response ->
                    if (response.has("csrfToken")) csrf = response.getString("csrfToken")
                }
            } finally {
                connection.disconnect()
            }
        }
    }
}
