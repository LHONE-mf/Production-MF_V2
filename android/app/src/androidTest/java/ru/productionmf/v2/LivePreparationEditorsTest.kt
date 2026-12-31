package ru.productionmf.v2

import android.os.Bundle
import android.os.Looper
import android.util.Base64
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.lifecycle.ViewModelProvider
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import java.io.IOException
import java.util.Timer
import java.util.UUID
import kotlin.concurrent.schedule
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.withTimeout
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeNotNull
import org.junit.Rule
import org.junit.Test

class LivePreparationCardTest {
    @OptIn(ExperimentalTestApi::class)
    @get:Rule val compose = createEmptyComposeRule()

    @Test fun publishedRecipeSurvivesAndroidRevision() {
        val value = InstrumentationRegistry.getArguments().getString("mfRecipeFixture")
        assumeNotNull(value)
        val fixture = JSONObject(String(Base64.decode(checkNotNull(value), Base64.DEFAULT), Charsets.UTF_8))
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            lateinit var model: FoundationModel
            scenario.onActivity { model = ViewModelProvider(it)[FoundationModel::class.java] }
            fun ready(page: Page, matches: (UiState) -> Boolean = { true }): UiState = runBlocking {
                val state = withTimeout(40_000) {
                    model.state.first { !it.busy && (it.error != null || it.page == page && matches(it)) }
                }
                assertNull("Переход к $page", state.error)
                state
            }
            ready(Page.Home)
            scenario.onActivity { model.logout() }
            ready(Page.Login)
            scenario.onActivity { model.login("queue-tech", fixture.getString("password")) }
            val home = ready(Page.Home) { it.techCards != null && it.catalog != null }
            assertEquals("technologist", home.profile?.role)
            val cards = checkNotNull(home.techCards).cards
            assertEquals(listOf("T15", "TEST"), cards.map { it.getString("code") }.sorted())
            val card = cards.single { it.getString("code") == "TEST" }
            val cardId = card.getString("cardId")
            val versions = card.getJSONArray("versions").objects()
            assertEquals(listOf("draft", "published"), versions.map { it.getString("status") })
            val original = canonicalOrderPlan(card.getJSONArray("versions"))
            val items = checkNotNull(home.catalog).items.associateBy { it.sku }
            val flags = listOf(true, false, null, true, false, null)
            val expected = flags.mapIndexed { i, flag ->
                JSONObject().put("itemId", items.getValue("R$i").itemId)
                    .put("quantityPerBatch", "100").putOpt("preparationRequired", flag)
            }
            fun materials(version: JSONObject) = version.getJSONObject("requirements").getJSONArray("materials")
            assertEquals(canonicalOrderPlan(JSONArray(expected)), canonicalOrderPlan(materials(versions.last())))

            fun tap(label: String) = compose.onNodeWithText(label).performScrollTo().performClick()
            tap("Техкарты")
            // Start from the published version (second), not the web draft whose last three items already changed.
            val publishedIndex = cards.flatMap { it.getJSONArray("versions").objects() }
                .indexOfFirst { it.getString("versionId") == card.getString("defaultPublishedVersionId") }
            compose.onAllNodesWithText("Подготовить новую версию")[publishedIndex].performScrollTo().performClick()
            tap("Обязателен ОТК: Нет")
            compose.onNodeWithText("Да").performClick()
            compose.onNodeWithText("Допуск расхождения массы (дословно, если задан)").performScrollTo().performTextReplacement("Проверка допуска")
            repeat(3) { compose.onAllNodesWithText("100")[0].performScrollTo().performTextReplacement("102") }
            for (i in 3..5) {
                tap("R$i · Сырьё $i")
                val replacement = 11 - i
                tap("R$replacement · Сырьё $replacement")
                expected[i].put("itemId", items.getValue("R$replacement").itemId).remove("preparationRequired")
            }
            compose.onNodeWithText("Причина изменения").performScrollTo().performTextReplacement("Проверка Android")
            tap("Сохранить черновик по Wi-Fi")

            // Only the normal server refresh supplies a new head to the local snapshot.
            val refreshed = ready(Page.TechCards) { it.techCards?.cards?.singleOrNull { row -> row.getString("cardId") == cardId }?.let { current ->
                current.getString("headVersionId") != card.getString("headVersionId")
            } == true }
            val saved = checkNotNull(refreshed.techCards).cards.single { it.getString("cardId") == cardId }
            assertEquals(card.getString("cardId"), saved.getString("cardId"))
            assertEquals(versions.last().getString("versionId"), saved.getString("defaultPublishedVersionId"))
            val history = saved.getJSONArray("versions").objects()
            assertEquals(original, canonicalOrderPlan(JSONArray(history.drop(1))))
            val head = history.first()
            assertEquals(saved.getString("headVersionId"), head.getString("versionId"))
            assertEquals(card.getString("headVersionId"), head.getString("baseVersionId"))
            val output = head.getJSONObject("requirements").getJSONArray("mixOutputs").getJSONObject(0)
            assertEquals(true, output.getBoolean("qcRequired"))
            assertEquals("Проверка допуска", output.getString("toleranceText"))
            assertEquals("draft", head.getString("status"))
            assertEquals(versions.first().getString("authorId"), head.getString("authorId"))
            expected.take(3).forEach { it.put("quantityPerBatch", "102") }
            assertEquals(canonicalOrderPlan(JSONArray(expected)), canonicalOrderPlan(materials(head)))
        }
    }
}

class LivePreparationOrderTest {
    @OptIn(ExperimentalTestApi::class)
    @get:Rule val compose = createEmptyComposeRule()

    @Test fun technologistRevisesWebOrder() {
        val value = InstrumentationRegistry.getArguments().getString("mfRecipeOrder")
        assumeNotNull(value)
        val fixture = JSONObject(String(Base64.decode(checkNotNull(value), Base64.DEFAULT), Charsets.UTF_8))
        // Restore the technologist session on the same approved device after LivePreparationCardTest.
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            lateinit var model: FoundationModel
            scenario.onActivity { model = ViewModelProvider(it)[FoundationModel::class.java] }
            fun ready(page: Page): UiState = runBlocking {
                val state = withTimeout(40_000) {
                    model.state.first { !it.busy && (it.error != null || it.page == page && it.catalog != null) }
                }
                assertNull("Переход к $page", state.error)
                state
            }
            val home = ready(Page.Home)
            assertEquals("technologist", home.profile?.role)
            val items = checkNotNull(home.catalog).items.associateBy { it.sku }
            fun tap(label: String) = compose.onNodeWithText(label).performScrollTo().performClick()
            assertEquals(0, compose.onAllNodesWithText("Приёмка упаковок").fetchSemanticsNodes().size)
            tap("ПЗ")
            ready(Page.Orders)

            // Independent authenticated GET, never the editor's POST response.
            fun read(path: String): JSONObject {
                lateinit var result: JSONObject
                scenario.onActivity { model.orderRequest(path, null, null) { result = it } }
                ready(Page.Orders)
                return result
            }
            val entry = read(ordersPath).getJSONArray("orders").objects().single { it.getString("title") == "Проверка" }
            val path = "$ordersPath/${entry.getString("orderId")}"
            val initial = read(path)
            val versions = initial.getJSONArray("versions").objects()
            assertEquals(listOf(2, 1), versions.map { it.getInt("version") })
            val approved = initial.getString("approvedVersionId")
            assertEquals(versions.last().getString("versionId"), approved)
            val decision = initial.getJSONArray("decisions").objects().single()
            assertEquals("force_approve", decision.getString("action"))
            assertEquals(approved, decision.getString("versionId"))

            fun checkRows(version: JSONObject, norm: String, replaced: Boolean) {
                val rows = version.getJSONObject("snapshot").getJSONObject("plan")
                    .getJSONObject("requirements").getJSONArray("materials")
                val expected = listOf(true, false, null, null, null, null).mapIndexed { i, flag ->
                    val index = if (i < 3 && !replaced) i else i + 3
                    JSONObject().put("itemId", items.getValue("R$index").itemId)
                        .put("quantityPerBatch", if (i < 3) norm else "100")
                        .putOpt("preparationRequired", if (replaced) null else flag)
                }
                assertEquals(canonicalOrderPlan(JSONArray(expected)), canonicalOrderPlan(rows))
            }
            checkRows(versions.first(), "101", false)
            tap("Загрузить ПЗ по Wi-Fi")
            ready(Page.Orders)
            tap("${entry.getString("number")} · Проверка")
            ready(Page.Orders)
            var previous = initial
            for (replace in listOf(false, true)) {
                tap("Изменить требования")
                repeat(3) { i ->
                    if (replace) {
                        tap("Материал: Сырьё $i · г")
                        tap("Сырьё ${i + 3} · г")
                    } else {
                        compose.onAllNodesWithText("101")[0].performScrollTo().performTextReplacement("103")
                    }
                }
                compose.onNodeWithText("Причина изменения").performScrollTo()
                    .performTextReplacement(if (replace) "Замена сырья" else "Изменение нормы")
                tap("Сохранить версию")
                ready(Page.Orders)
                val saved = read(path)
                val history = saved.getJSONArray("versions").objects()
                val head = history.first()
                assertEquals(saved.getString("currentVersionId"), head.getString("versionId"))
                assertEquals(previous.getString("currentVersionId"), head.getString("baseVersionId"))
                assertEquals(versions.first().getString("authorId"), head.getString("authorId"))
                assertEquals("submitted", saved.getString("status"))
                assertEquals(approved, saved.getString("approvedVersionId"))
                assertEquals(canonicalOrderPlan(initial.getJSONArray("decisions")), canonicalOrderPlan(saved.getJSONArray("decisions")))
                assertEquals(canonicalOrderPlan(previous.getJSONArray("versions")), canonicalOrderPlan(JSONArray(history.drop(1))))
                checkRows(head, "103", replace)
                previous = saved
            }

            // v1 is still approved, but the submitted revision must not calculate against it.
            val demandPath = "$path/raw-material-demand"
            val context = InstrumentationRegistry.getInstrumentation().targetContext
            WifiApi(context).use { api ->
                try {
                    runBlocking {
                        api.request(checkNotNull(home.settings).origin, demandPath, token = checkNotNull(Vault(context).session()))
                    }
                    error("Получена потребность до утверждения текущей версии")
                } catch (rejection: ApiRejected) {
                    assertEquals(409, rejection.status)
                    assertEquals("version_stale", rejection.code)
                }
            }

            tap("Утвердить")
            tap("Подтвердить решение")
            ready(Page.Orders)
            val confirmed = read(path)
            val revision = previous.getString("currentVersionId")
            assertEquals("approved", confirmed.getString("status"))
            assertEquals(revision, confirmed.getString("currentVersionId"))
            assertEquals(revision, confirmed.getString("approvedVersionId"))
            assertEquals(canonicalOrderPlan(previous.getJSONArray("versions")), canonicalOrderPlan(confirmed.getJSONArray("versions")))
            val decisions = confirmed.getJSONArray("decisions").objects()
            assertEquals(listOf("force_approve", "approve"), decisions.map { it.getString("action") })
            assertEquals(canonicalOrderPlan(decision), canonicalOrderPlan(decisions.first()))
            assertEquals(revision, decisions.last().getString("versionId"))
            assertEquals(versions.first().getString("authorId"), decisions.last().getString("authorId"))

            // One 1 kg batch on a 1 kg basis. Match exact quantities by item, independent of response order.
            val demand = read(demandPath)
            assertEquals(entry.getString("orderId"), demand.getString("orderId"))
            assertEquals(revision, demand.getString("versionId"))
            val lines = demand.getJSONArray("materials").objects()
            assertEquals(6, lines.size)
            val expectedRows = (3..8).map { i ->
                val id = items.getValue("R$i").itemId
                val line = lines.single { it.getString("itemId") == id }
                assertEquals("г", line.getString("unit"))
                val grams = if (i < 6) "103" else "100"
                assertEquals(grams, line.get("quantity"))
                "$id · $grams г"
            }

            requestApprovedMaterials(scenario, model, fixture, demand, expectedRows)
        }
    }

    private fun requestApprovedMaterials(
        scenario: ActivityScenario<MainActivity>, model: FoundationModel, fixture: JSONObject, demand: JSONObject,
        expectedRows: List<String>,
    ) {
        val path = "$ordersPath/${demand.getString("orderId")}"
        val base = JSONObject().put("baseVersionId", demand.getString("versionId"))
        val operation = UUID.randomUUID().toString()
        val workshop = fixture.getString("source")
        val chief = ServerFlowTest.Office(fixture.getString("officeOrigin"))
        runBlocking {
            chief.request("/auth/login", JSONObject().put("organizationId", fixture.getString("organizationId"))
                .put("login", "queue-chief").put("password", fixture.getString("password")))
            val stage = JSONObject().put("stage", "Замес").put("operationId", operation)
                .put("workshopId", workshop).put("predecessorIds", JSONArray())
            chief.request("$path/route", JSONObject(base.toString()).put("selectedInputs", JSONArray())
                .append("operations", stage), method = "PUT")
            chief.request("$path/operations/$operation/issue", base, method = "PUT")
        }

        scenario.onActivity { model.logout() }
        runBlocking { withTimeout(40_000) { model.state.first { !it.busy && it.page == Page.Login } } }
        scenario.onActivity { model.login("queue-master", fixture.getString("password")) }
        fun awaitText(text: String) {
            compose.waitUntil(40_000) { compose.onAllNodesWithText(text).fetchSemanticsNodes().size == 1 }
        }
        awaitText("Очередь участка")
        compose.onNodeWithText("Очередь участка").performScrollTo().performClick()
        val action = "Запрос материалов · Замес"
        compose.waitUntil(40_000) {
            model.queueReady("supervisor") && compose.onAllNodesWithText(action).fetchSemanticsNodes().size == 1
        }
        val session = model.queueSessionIdentity
        val network = model.queueNetworkChanges.value
        val send = "Отправить запрос"
        val dialogText = hasAnyAncestor(isDialog()) and SemanticsMatcher.keyIsDefined(SemanticsProperties.Text)
        var last = ""
        fun observe(phase: String): Boolean {
            val labels = compose.onAllNodes(dialogText, useUnmergedTree = true).fetchSemanticsNodes()
                .flatMap { it.config[SemanticsProperties.Text] }.map { text ->
                    when (text.text) {
                        "Запрос материалов для замеса" -> "title"
                        "Ожидание актуальной очереди участка…" -> "waitingQueue"
                        "Загрузка квитанции…" -> "loading"
                        "Подтверждённая квитанция не найдена." -> "missing"
                        "Проверить квитанцию" -> "check"
                        "Повторить отправку" -> "retry"
                        "Не удалось получить ответ по Wi-Fi." -> "wifi"
                        "Не удалось подтвердить подлинность HTTPS-сервера." -> "tls"
                        "Операция или доступ к ней больше недоступны." -> "denied"
                        send -> "send"
                        else -> "other"
                    }
                }
            val count = compose.onAllNodesWithText(send).fetchSemanticsNodes().size
            val state = model.state.value
            val trace = "$phase page=${state.page} ready=${model.queueReady("supervisor")} " +
                "sameSession=${session === model.queueSessionIdentity} networkDelta=${model.queueNetworkChanges.value - network} " +
                "syncError=${state.syncError != null} action=${compose.onAllNodesWithText(action).fetchSemanticsNodes().size} " +
                "dialog=$labels submit=$count"
            if (trace != last) {
                InstrumentationRegistry.getInstrumentation().sendStatus(2, Bundle().apply { putString("materialForm", trace) })
                last = trace
            }
            if (phase == "before") {
                assertEquals(0, count)
                assertTrue("Unexpected dialog before click", "title" !in labels)
            }
            return count == 1 && labels.count { it == "title" } == 1 && "missing" in labels && "send" in labels
        }
        compose.onNodeWithText(action).performScrollTo()
        observe("before")
        compose.onNodeWithText(action).assertIsDisplayed().assertIsEnabled().performClick()
        compose.waitUntil(40_000) { observe("after") }
        compose.onNodeWithText(send).assertIsDisplayed().assertIsEnabled().performClick()
        // None of R3–R8 has stock in this workshop. All six demand lines must reach the request.
        val body = hasAnyAncestor(isDialog()) and hasAnyAncestor(hasScrollAction())
        val accepted = "Запрос принят · "
        compose.waitUntil(40_000) {
            compose.onAllNodes(body and hasText(accepted, substring = true), useUnmergedTree = true)
                .fetchSemanticsNodes().isNotEmpty()
        }
        // Exclude only the receipt timestamp. Keep every material text, including duplicates.
        val texts = compose.onAllNodes(body and SemanticsMatcher.keyIsDefined(SemanticsProperties.Text), useUnmergedTree = true)
            .fetchSemanticsNodes().flatMap { it.config[SemanticsProperties.Text] }.map { it.text }
        val actualRows = texts - texts.single { it.startsWith(accepted) }
        // Only classify the frozen snapshot for diagnostics. Never drop a non-material text.
        fun trace(source: String, rows: List<String>) {
            val labels = rows.map { text ->
                val index = expectedRows.indexOf(text)
                when {
                    index >= 0 -> "R${index + 3}"
                    text == "Квитанция не получена. Повтор использует исходный ключ." -> "uncertain"
                    text == "Отправка запроса…" -> "sending"
                    text == "Загрузка квитанции…" -> "loading"
                    text.contains(" · ") -> "unexpected-row"
                    else -> "other-text"
                }
            }
            InstrumentationRegistry.getInstrumentation().sendStatus(2, Bundle().apply {
                putString("materialRows", "$source count=${rows.size} $labels")
            })
        }
        trace("UI", actualRows)
        val expected = demand.getJSONArray("materials").objects()
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val origin = fixture.getString("origin")
        val requestPath = "$path/material-request"
        val (receipt, posted) = runBlocking {
            WifiApi(context).use { api ->
                val saved = api.request(origin, requestPath, token = checkNotNull(Vault(context).session()))
                val post = api.request(origin, "/__queue_probe").getJSONArray("Запрос материалов").objects()
                    .single { it.getString("path") == "/api/v1$requestPath" && it.getInt("status") == 201 }
                saved to JSONObject(post.getString("receipt"))
            }
        }
        for ((source, response) in listOf("POST" to posted, "GET" to receipt)) {
            trace(source, response.getJSONArray("materials").objects().map {
                "${it.getString("itemId")} · ${it.getString("quantity")} ${it.getString("unit")}"
            })
        }
        assertEquals(6, actualRows.size)
        assertEquals(expectedRows.sorted(), actualRows.sorted())
        assertEquals(canonicalOrderPlan(posted), canonicalOrderPlan(receipt))
        assertEquals(fixture.getString("supervisor"), receipt.getString("authorId"))
        assertEquals(workshop, receipt.getString("workshopId"))
        assertEquals(operation, receipt.getString("operationId"))
        assertEquals(demand.getString("orderId"), receipt.getString("orderId"))
        assertEquals(demand.getString("versionId"), receipt.getString("versionId"))
        assertEquals(expected.map(::canonicalOrderPlan).sorted(),
            receipt.getJSONArray("materials").objects().map(::canonicalOrderPlan).sorted())
    }
}

private fun traceReceiptThreads(trace: (String) -> Unit, exercise: () -> Unit) {
    val instrumentation = Thread.currentThread()
    val timer = Timer(true)
    timer.schedule(25_000L, 25_000L) {
        for ((name, thread) in listOf("main" to Looper.getMainLooper().thread, "test" to instrumentation)) {
            trace("$name ${thread.state} " + thread.stackTrace.take(24).joinToString(" ") {
                "${it.className}.${it.methodName}:${it.lineNumber}"
            })
        }
    }
    try {
        exercise()
    } finally {
        timer.cancel()
    }
}

private fun receiptStep(damage: Boolean, step: String) {
    val message = "damage=$damage $step"
    android.util.Log.i("MFQueueWindow", "R3-60 $message")
    InstrumentationRegistry.getInstrumentation().sendStatus(2, Bundle().apply { putString("roomReceipt", message) })
}

// Continue the approved order in the same supervisor session after Chromium dispatch.
class LiveTransferReceiptTest {
    @OptIn(ExperimentalTestApi::class)
    @get:Rule val compose = createEmptyComposeRule(effectContext = StandardTestDispatcher())

    private fun acceptOnScreen(sent: IncomingTransfer, place: ReceiptLocation) {
        fun trace(step: String) = receiptStep(false, step)
        trace("launch")
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            fun await(text: String, count: Int = 1) {
                compose.waitUntil(40_000) { compose.onAllNodesWithText(text).fetchSemanticsNodes().size == count }
            }
            fun tap(text: String) = compose.onNodeWithText(text).performScrollTo().performClick()

            await("Приёмка упаковок")
            scenario.onActivity {
                val model = ViewModelProvider(it)[FoundationModel::class.java]
                assertEquals("supervisor", model.state.value.profile?.role)
            }
            trace("open-transfers")
            tap("Приёмка упаковок")
            await("R3-60 · Сырьё 3")
            await("ПЗ ${sent.orderNumber} · А · Выдано · партия R3-v4 · 60 г")
            // Both mix inputs and training package A are here. Training package B is still waiting.
            val accepted = "Принята · ${place.code}"
            await(accepted, 3)
            tap("Принять · R3-60")
            await("Место фактической приёмки")
            compose.onNodeWithText(place.code).performClick()
            await("Выбрано · ${place.code}")
            tap("Недостача или повреждение")
            compose.onNodeWithText("Фактически принято").performScrollTo().performTextReplacement("58")
            compose.onNodeWithText("Из них повреждено").performScrollTo().performTextReplacement("5")
            compose.onNodeWithText("Описание повреждения").performScrollTo().performTextReplacement("Разрыв")
            compose.onNodeWithText("Подтвердить приёмку упаковки").performClick()
            await("Приёмка подтверждена.")
            await(accepted, 4)
            await("Принято 58 · расхождение 2 · изолировано при приёмке 5 г")
            await("R3-60 · Сырьё 3")
            await("Резерв 0 · доступно 53 г")
            await("Принять · Учебная упаковка B")
            assertEquals(0, compose.onAllNodesWithText("Принять · R3-60").fetchSemanticsNodes().size)
            trace("accepted-before-close")
        }
        trace("closed")
    }

    @Test fun receiveDispatchedPackage() = verifyTransferReceipt(false, ::acceptOnScreen)
}

// The live damage route uses the Android scheduler, as in the other server-backed queue tests.
class LiveTransferDamageTest {
    @Test fun damageReceivedPackage() = verifyTransferReceipt(true) { sent, _ ->
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val ui = QueueDeviceUi(instrumentation.uiAutomation, instrumentation.targetContext.packageName)
        fun trace(step: String) = receiptStep(true, step)
        trace("launch")
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            with(ui) {
                awaitUnique("Приёмка упаковок")
                scenario.onActivity {
                    assertEquals("supervisor", ViewModelProvider(it)[FoundationModel::class.java].state.value.profile?.role)
                }
                trace("open-transfers")
                press("Приёмка упаковок")
                awaitUnique("R3-60 · Сырьё 3")
                awaitUnique("ПЗ ${sent.orderNumber} · А · Выдано · партия R3-v4 · 60 г")
                awaitUnique("Резерв 0 · доступно 53 г")
                trace("open-damage")
                awaitUnique("Повреждение · R3-60")
                trace("scrolled")
                press("Повреждение · R3-60")
                trace("clicked")
                awaitUnique("Повреждено дополнительно")
                trace("dialog")
                type("Повреждено дополнительно", "3")
                trace("quantity")
                type("Описание повреждения", "Прокол после получения")
                trace("description")
                awaitUnique("3")
                awaitUnique("Прокол после получения")
                trace("values-confirmed")
                awaitUnique("Изолировать")
                trace("submit-damage")
                press("Изолировать")
                trace("await-replay")
                awaitUnique("Повторить с тем же ID · R3-60")
                awaitUnique("Физически 58 · сейчас изолировано 8")
                awaitUnique("Резерв 0 · доступно 50 г")
                trace("before-replay")
                press("Повторить с тем же ID · R3-60")
                trace("await-confirmation")
                awaitUnique("Повреждение зарегистрировано.")
                // The old row already said 58/8. Only a fresh read clears the pending command.
                awaitUnique("Повреждение · R3-60")
                assertMissing("Повторить с тем же ID · R3-60")
                awaitUnique("Физически 58 · сейчас изолировано 8")
                awaitUnique("Резерв 0 · доступно 50 г")
                instrumentation.waitForIdleSync()
                trace("refreshed-before-close")
            }
        }
        trace("closed")
    }
}

private fun verifyTransferReceipt(expectDamage: Boolean, onScreen: (IncomingTransfer, ReceiptLocation) -> Unit) {
    val args = InstrumentationRegistry.getArguments()
    val id = args.getString("mfDispatch")
    assumeNotNull(id)
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val vault = Vault(context)
    val settings = checkNotNull(vault.settings())
    val token = checkNotNull(vault.session())
    val replay = args.getString("mfPhase") == "replay"
    val damage = args.getString("mfPhase") == "damage"
    check(damage == expectDamage)
    runBlocking {
        WifiApi(context).use { wifi ->
            val queue = loadTransferReceipts(wifi, settings, token)
            val sent = queue.transfers.single { it.id == id }
            assertEquals("R3-60", sent.packageCode)
            assertEquals("R3-v4", sent.lotNumber)
            assertEquals("Сырьё 3", sent.item)
            assertEquals("60 г", sent.amount)
            val place = queue.locations.single { it.workshopId == sent.workshopId && it.code == "Android mix" }
            assertEquals(if (replay || damage) place.code else null, sent.receivedLocation)
            if (replay) {
                val command = TransferReceiptCommand(sent, place, checkNotNull(args.getString("mfReceiptKey")),
                    ReceiptAmounts("58", "5", "Разрыв"))
                assertEquals("applied", sendTransferReceipt(wifi, settings, token, command))
            } else {
                traceReceiptThreads({ android.util.Log.i("MFQueueWindow", "R3-60 $it") }) { onScreen(sent, place) }
            }
            val received = loadTransferReceipts(wifi, settings, token, vault).transfers.single { it.id == id }
            val target = checkNotNull(received.target)
            assertTrue(validUuid(target.position) && validUuid(target.receipt))
            val expected = DamageTarget(target.position, place.id, target.receipt, if (damage) "2" else "1",
                "58", if (damage) "8" else "5", pending = null)
            if (replay) {
                assertEquals(args.getString("mfReceiptKey"), target.receipt)
                assertEquals(sent, received)
            }
            if (damage) assertEquals(checkNotNull(sent.target).copy(revision = "2", isolated = "8"), target)
            assertEquals(sent.copy(receivedLocation = place.code, target = expected,
                availability = if (damage) "Резерв 0 · доступно 50 г" else "Резерв 0 · доступно 53 г",
                balance = "Принято 58 · расхождение 2 · изолировано при приёмке 5 г"), received)
        }
    }
}

class ReceiptRefreshTest {
    @OptIn(ExperimentalTestApi::class)
    @get:Rule val compose = createEmptyComposeRule(effectContext = StandardTestDispatcher())

    private fun trace(step: String) {
        InstrumentationRegistry.getInstrumentation().sendStatus(2, Bundle().apply { putString("receiptProbe", step) })
    }

    private fun setter(label: String) = checkNotNull(compose.onNodeWithText(label).assertIsEnabled()
        .fetchSemanticsNode().config[SemanticsActions.SetText].action)

    private fun count(text: String) = compose.onAllNodesWithText(text).fetchSemanticsNodes().size
    private fun await(text: String) = compose.waitUntil(40_000) { count(text) == 1 }

    @Test fun receiptEditsBeforeNextFrame() {
        val place = ReceiptLocation("location", "site", "А")
        val transfer = IncomingTransfer("transfer", "event", "operation", "site", "А", "1", "R3-60", "R3-v4",
            "Сырьё 3", "60 г", null, "master", true, null, null, null)
        val queue = TransferReceiptQueue(listOf(transfer), listOf(place), null)
        val network = MutableStateFlow(2L)
        val sent = mutableListOf<TransferReceiptCommand>()
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                activity.setContent {
                    Column(Modifier.verticalScroll(rememberScrollState())) {
                        TransferReceiptScreen(emptyList(), network, { queue }, { sent.add(it); "applied" })
                    }
                }
            }
            val accept = "Принять · R3-60"
            await(accept)
            compose.onNodeWithText(accept).performScrollTo().assertIsEnabled().performClick()
            await("Место фактической приёмки")
            compose.onNodeWithText(place.code).performClick()
            await("Выбрано · ${place.code}")
            compose.onNodeWithText("Недостача или повреждение").performScrollTo().performClick()
            await("Фактически принято")
            val quantity = setter("Фактически принято")
            val damage = setter("Из них повреждено")
            compose.runOnIdle {
                assertTrue(quantity(AnnotatedString("58")))
                assertTrue(damage(AnnotatedString("5")))
            }
            val confirm = "Подтвердить приёмку упаковки"
            compose.onNodeWithText(confirm).assertIsNotEnabled()
            compose.onNodeWithText("Описание повреждения").performScrollTo().performTextReplacement("Разрыв")
            compose.onNodeWithText(confirm).assertIsEnabled().performClick()
            await("Приёмка подтверждена.")
            compose.waitForIdle()
            assertEquals(ReceiptAmounts("58", "5", "Разрыв"), sent.single().amounts)
        }
    }

    @Test fun damageDuringStatusRefresh() {
        traceReceiptThreads(::trace) {
            exercise(false)
            exercise(true)
        }
    }

    private fun exercise(refresh: Boolean) {
        fun mark(step: String) = trace("refresh=$refresh $step")
        val transfer = IncomingTransfer("transfer", "event", "operation", "site", "А", "1", "R3-60", "R3-v4",
            "Сырьё 3", "60 г", "А", "master", true, null,
            DamageTarget("position", "location", "receipt", "1", "58", "5"), "Резерв 0 · доступно 53 г")
        var queue = TransferReceiptQueue(listOf(transfer), emptyList(), null)
        val role = mutableStateOf("supervisor")
        val network = MutableStateFlow(2L)
        val statuses = mutableStateOf(emptyList<TransferStatus>())
        val release = CompletableDeferred<Unit>()
        var reads = 0
        val sent = mutableListOf<TransferReceiptCommand>()
        val description = "Прокол после получения"
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                activity.setContent {
                    Column(Modifier.verticalScroll(rememberScrollState())) {
                        key(role.value) {
                            TransferReceiptScreen(statuses.value, network, {
                                reads++
                                if (statuses.value.isNotEmpty()) release.await()
                                queue
                            }, { command ->
                                sent.add(command)
                                if (refresh && sent.size == 1) {
                                    val saved = org.json.JSONArray(listOf(command.key, "1", "3", description)).toString()
                                    val pending = checkNotNull(transfer.target).copy(isolated = "8", revision = "2", pending = saved)
                                    queue = queue.copy(transfers = listOf(transfer.copy(target = pending)))
                                    throw IOException("ACK")
                                }
                                "applied"
                            })
                        }
                    }
                }
            }
            val open = "Повреждение · R3-60"
            val field = "Повреждено дополнительно"
            await(open)
            compose.onNodeWithText(open).performScrollTo()
            mark("scroll")
            compose.onNodeWithText(open).assertIsEnabled().performClick()
            mark("click")
            await(field)
            mark("dialog")
            if (refresh) {
                // Both accessibility actions can arrive before Compose draws another frame.
                val quantity = setter(field)
                val reason = setter("Описание повреждения")
                compose.runOnIdle {
                    assertTrue(quantity(AnnotatedString("3")))
                    assertTrue(reason(AnnotatedString(description)))
                }
                mark("same-frame")
            } else {
                compose.onNodeWithText(field).performTextReplacement("3")
                await("3")
                mark("quantity")
                compose.onNodeWithText("Описание повреждения").performTextReplacement(description)
            }
            await("3")
            await(description)
            mark("both-values")
            if (refresh) {
                compose.runOnIdle { statuses.value = listOf(TransferStatus("event", "applied", null)) }
                await("Загрузка отправок…")
            }
            val retained = count(field) == 1 && count("3") == 1 && count(description) == 1
            mark("held retained=$retained reads=$reads")
            assertTrue("Open damage form must remain mounted during status refresh", retained)
            if (refresh) compose.onNodeWithText("Изолировать").assertIsNotEnabled()
            release.complete(Unit)
            await(open)
            await(field)
            await("3")
            await(description)
            mark("restored")
            compose.onNodeWithText("Изолировать").assertIsEnabled().performClick()
            mark("submit")
            if (refresh) {
                val replay = "Повторить с тем же ID · R3-60"
                await(replay)
                assertEquals(0, count(field))
                val confirmed = checkNotNull(transfer.target).copy(isolated = "8", revision = "2")
                queue = queue.copy(transfers = listOf(transfer.copy(target = confirmed)))
                compose.onNodeWithText(replay).performScrollTo().performClick()
                mark("replay")
            }
            await("Повреждение зарегистрировано.")
            assertEquals(0, count(field))
            assertEquals(if (refresh) 2 else 1, sent.size)
            assertTrue(sent.all { it.damageOnly && it.key == sent.first().key &&
                it.amounts == ReceiptAmounts("58", "3", description) && it.transfer.target?.revision == "1" })
            if (refresh) {
                await(open)
                compose.onNodeWithText(open).performScrollTo().performClick()
                await(field)
                compose.onNodeWithText(field).performTextReplacement("3")
                await("3")
                compose.runOnIdle { role.value = "operator" }
                await(open)
                assertEquals(0, count(field))
                assertEquals(0, count("3"))
                assertEquals(2, sent.size)
                mark("role-changed")
            }
            compose.waitForIdle()
            mark("dialog-closed")
        }
        mark("activity-closed")
    }
}

class ReceiptWarningTest {
    @OptIn(ExperimentalTestApi::class)
    @get:Rule val compose = createEmptyComposeRule(effectContext = StandardTestDispatcher())

    @Test fun masterQueue() {
        val args = InstrumentationRegistry.getArguments()
        val phase = args.getString("mfWarning")
        assumeNotNull(phase)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val vault = Vault(context)
        val settings = checkNotNull(vault.settings()).copy(origin = checkNotNull(args.getString("mfDirect")))
        val token = checkNotNull(vault.session())
        val statuses = mutableStateOf(emptyList<TransferStatus>())
        var allowRefresh = CompletableDeferred<Unit>()
        var refreshing = false
        WifiApi(context).use { api ->
            ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
                scenario.onActivity { activity ->
                    activity.setContent {
                        Column {
                            TransferReceiptScreen(statuses.value, api.networkChanges, {
                                if (refreshing) allowRefresh.await()
                                val queue = loadTransferReceipts(api, settings, token)
                                assertEquals(Looper.getMainLooper(), Looper.myLooper())
                                queue
                            }, { error("Read only") })
                        }
                    }
                }
                fun checkQueue() {
                    compose.waitUntil(40_000) {
                        compose.onAllNodesWithText("партия", substring = true).fetchSemanticsNodes().isNotEmpty()
                    }
                    val expected = if (phase == "pending") 1 else 0
                    compose.onAllNodesWithText("превышен срок ожидания", substring = true).assertCountEquals(expected)
                    compose.onAllNodesWithText("Участок А · Выдано · превышен срок ожидания отправки: 1. Приёмки не применены.")
                        .assertCountEquals(expected)
                }
                checkQueue()
                // The two responses can be identical. Hold the next read until the old rows disappear.
                compose.runOnIdle { refreshing = true }
                compose.onNodeWithText("Обновить отправки").performClick()
                compose.waitUntil(40_000) {
                    compose.onAllNodesWithText("Загрузка отправок…").fetchSemanticsNodes().isNotEmpty()
                }
                allowRefresh.complete(Unit)
                checkQueue()
                if (phase == "pending") {
                    compose.onNodeWithText("Принять · Учебная упаковка B").performClick()
                    compose.onNodeWithText("Недостача или повреждение").performScrollTo().performClick()
                    compose.onNodeWithText("Фактически принято").performScrollTo().performTextReplacement("2.8")
                    compose.onNodeWithText("Из них повреждено").performScrollTo().performTextReplacement("0.5")
                    compose.onNodeWithText("Описание повреждения").performScrollTo().performTextReplacement("Надрыв")
                    compose.runOnIdle {
                        allowRefresh = CompletableDeferred()
                        statuses.value = listOf(TransferStatus(UUID.randomUUID().toString(), "applied", null))
                    }
                    compose.waitUntil(40_000) {
                        compose.onAllNodesWithText("Загрузка отправок…").fetchSemanticsNodes().isNotEmpty()
                    }
                    allowRefresh.complete(Unit)
                    checkQueue()
                    for (value in listOf("2.8", "0.5", "Надрыв")) compose.onAllNodesWithText(value).assertCountEquals(1)
                }
            }
        }
    }
}
