package ru.productionmf.v2

import android.util.Base64
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performClick
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeNotNull
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performScrollTo
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Rule
import org.junit.Test

class OrderRecipeEditorTest {
    @get:Rule val compose = createComposeRule()

    @Test fun selectProducedSuspension() {
        val value = InstrumentationRegistry.getArguments().getString("mfReuse")
        assumeNotNull(value)
        val fixture = JSONObject(String(Base64.decode(checkNotNull(value), Base64.DEFAULT), Charsets.UTF_8))
        val office = ServerFlowTest.Office(fixture.getString("origin"))
        val id = fixture.getString("draftId")
        val draft = runBlocking {
            office.request("/auth/login", JSONObject().put("organizationId", fixture.getString("organizationId"))
                .put("login", "queue-chief").put("password", fixture.getString("password")))
            office.request("/production-orders/drafts/$id")
        }
        val version = DraftVersion(id, draft.getInt("revision"), draft.getString("updatedAt"), DraftSpec.from(draft.getJSONObject("spec")))
        val original = JSONObject(checkNotNull(version.spec.orderPlan))
        assertEquals(0, original.getJSONObject("route").getJSONArray("selections").length())
        val request = OrderRequest { path, body, _, receive ->
            receive(runBlocking { office.request(path, body) })
        }
        val edited = mutableStateOf<DraftSpec?>(null)
        compose.setContent {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                val plan = edited.value?.orderPlan
                if (plan == null) DraftOrderActions(DraftView(version, null), false, request) { edited.value = it }
                else OrderPlanEditor(JSONObject(plan), {}, emptyList(), emptyList(), null,
                    editableSource = true, chief = true, enabled = true)
            }
        }
        compose.onNodeWithText("Проверить полноту").performScrollTo().performClick()
        compose.onNodeWithText("Стадии по требованиям · Замес").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("партия web-1 · web-pack", substring = true).performScrollTo().performClick()
        compose.onNodeWithText("Суспензия · 1 kg · " + fixture.getString("positionId")).performScrollTo().assertIsDisplayed()
        compose.runOnIdle {
            val selected = checkNotNull(edited.value)
            selected.validate()
            original.getJSONObject("route").getJSONArray("selections").put(JSONObject()
                .put("positionId", fixture.getString("positionId")).put("quantity", "1").put("unit", "kg"))
            assertEquals(canonicalOrderPlan(original), selected.orderPlan)
        }
    }

    private suspend fun registerDamage(
        fixture: JSONObject, api: WifiApi, vault: Vault, settings: ServerSettings, token: String, author: String,
    ) {
        val proxy = settings.copy(origin = fixture.getString("proxyOrigin"))
        val owner = outputDamageOwner(proxy, author, "web-pack")
        val reason = "Трещина корпуса"
        fun await(text: String) {
            compose.waitUntil(10_000) { compose.onAllNodesWithText(text).fetchSemanticsNodes().size == 1 }
            compose.onNodeWithText(text).performScrollTo().assertIsDisplayed()
        }
        fun find() {
            compose.onNodeWithText("Повреждение выпуска").performClick()
            compose.onNodeWithText("Код упаковки").performTextReplacement("web-pack")
            compose.onNodeWithText("Найти выпуск").assertIsDisplayed().assertIsEnabled().performClick()
        }
        suspend fun posts() = api.request(proxy.origin, "/__queue_probe").getJSONArray("outputKeys")
        compose.setContent {
            OutputDamageButton { code, report ->
                val pending = vault.pendingDamage(owner)
                outputDamage(api, vault, proxy, token, author, code, report).also { result ->
                    if (report == null && pending != null) {
                        assertEquals(JSONObject(pending).getString("key"), result.getString("key"))
                    }
                }
            }
        }
        find()
        await("Партия web-1 · А · Выдано / Android mix")
        await("Целиком · 1 kg")
        compose.onNodeWithText("web-pack").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Опишите повреждение").performScrollTo().performTextReplacement(reason)
        compose.onNodeWithText("Подтверждаю повреждение всей упаковки").performClick()
        await("Нет подтверждения. Повторите поиск по тому же коду.")
        compose.onNodeWithText("Закрыть").performClick()
        val saved = checkNotNull(vault.pendingDamage(owner))
        val report = JSONObject(saved)
        assertEquals(fixture.getString("positionId"), report.getString("positionId"))
        assertEquals(reason, report.getString("reason"))
        val keys = JSONArray().put(report.getString("key"))
        assertEquals(keys.toString(), posts().toString())

        val office = ServerFlowTest.Office(settings.origin)
        office.request("/auth/login", JSONObject().put("organizationId", fixture.getString("organizationId"))
            .put("login", "queue-chief").put("password", fixture.getString("password")))
        suspend fun scope(vararg ids: String) {
            val updated = office.request("/employees/$author", JSONObject().put("workshopIds", JSONArray(ids.toList())), method = "PATCH")
            assertEquals(author, updated.getString("employeeId"))
            val assigned = updated.getJSONArray("workshopIds")
            assertEquals(ids.sorted(), List(assigned.length()) { assigned.getString(it) }.sorted())
        }
        val empty = fixture.getString("empty")
        scope(empty)
        try {
            find()
            await("Нет доступа к участку. Запись сохранена для повтора.")
            compose.onNodeWithText("Повторить отправку").assertDoesNotExist()
            compose.onNodeWithText("Закрыть").performClick()
            assertEquals(saved, vault.pendingDamage(owner))
            assertEquals(keys.toString(), posts().toString())
        } finally {
            scope(fixture.getString("source"), empty)
        }
        find()
        await("Подтвердите повтор прежней записи")
        compose.onNodeWithText(reason).performScrollTo().assertIsDisplayed().assertIsNotEnabled()
        compose.onNodeWithText("Повторить отправку").performClick()
        await("Повреждение зарегистрировано. Вся упаковка изолирована.")
        assertEquals(keys.put(report.getString("key")).toString(), posts().toString())
        check(vault.pendingDamage(owner) == null)
    }

    private suspend fun consumeReleased(fixture: JSONObject, api: WifiApi, vault: Vault, token: String, author: String) {
        val settings = checkNotNull(vault.settings())
        assertEquals(fixture.getString("proxyOrigin"), settings.origin)
        val order = fixture.getJSONObject("competing")
        val operation = order.getString("operationId")
        val expected = fixture.getJSONObject("receipt")
        val grams = fixture.optBoolean("density")
        val unit = if (grams) "g" else "kg"
        val quantity = if (grams) "1000" else "1"
        suspend fun consume(action: ConsumptionAction) = mixingConsumption(api, vault, settings, token, author, operation, action)
        suspend fun posts() = api.request(settings.origin, "/__queue_probe").getJSONArray("followDraw").objects()
        fun saved() = checkNotNull(vault.criticalStart(settings, author, "consumption:$operation"))
        if (fixture.getString("phase") == "draw") {
            val checkStart = criticalStart(api, vault, settings, token, author, operation, StartAction.Check, null)
            val started = criticalStart(api, vault, settings, token, author, operation, StartAction.Confirm,
                checkNotNull(checkStart.live))
            check(started.started && started.freshConfirmation)
            val choices = consume(ConsumptionAction.Open) as ConsumptionView.Choose
            assertEquals(order.getString("versionId"), choices.version)
            val source = choices.sources.single()
            assertEquals(expected.getString("positionId"), source.position)
            assertEquals(expected.getString("outputLotId"), source.lot)
            assertEquals(expected.getString("handlingUnitId"), source.handlingUnit)
            check(source.eligible && source.quantity == quantity && source.unit == unit)
            val input = checkNotNull(ConsumptionInput.read(choices.version, source, "0"))
            val preview = consume(ConsumptionAction.Preview(input)) as ConsumptionView.Preview
            assertEquals("0", preview.calculated)
            assertEquals("0", preview.difference)
            val lost = runCatching { consume(ConsumptionAction.Confirm(input)) }.exceptionOrNull()
            check(lost is java.io.IOException && lost !is ApiRejected)
        }
        val pending = saved().getJSONObject("pending")
        val first = posts().single()
        assertEquals(201, first.getInt("status"))
        assertEquals(pending.getString("key"), first.getString("key"))
        assertEquals(pending.getString("body"), first.getString("body"))
        assertEquals("/api/v1/operations/$operation/mixing-inputs/consume", first.getString("path"))
        if (fixture.getString("phase") == "draw") return
        val restored = consume(ConsumptionAction.Open) as ConsumptionView.Pending
        assertEquals(first.getString("key"), restored.key)
        val posted = consume(ConsumptionAction.Retry(restored.key)) as ConsumptionView.Posted
        assertEquals("0 $unit", posted.reserved)
        assertEquals(JSONObject(first.getString("receipt")).getString("movementId"), posted.movement)
        check(!saved().has("pending"))
        val attempts = posts()
        assertEquals(2, attempts.size)
        assertEquals(canonicalOrderPlan(JSONObject(first.getString("receipt"))),
            canonicalOrderPlan(JSONObject(attempts.last().getString("receipt"))))
        for (field in listOf("key", "body", "path", "status")) {
            assertEquals(first.get(field), attempts.last().get(field))
        }
    }

    @Test fun approvedSuspensionStart() {
        val value = InstrumentationRegistry.getArguments().getString("mfFollowOn")
        assumeNotNull(value)
        val fixture = JSONObject(String(Base64.decode(checkNotNull(value), Base64.DEFAULT), Charsets.UTF_8))
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val vault = Vault(app)
        val settings = checkNotNull(vault.settings()).copy(origin = fixture.getString("origin"))
        val token = checkNotNull(vault.session())
        val author = fixture.getString("first")
        runBlocking {
            WifiApi(app).use { api ->
                // Wait for Wi-Fi and default route callbacks before the queue snapshots the revision.
                withTimeout(10_000) { api.networkChanges.first { it >= 2L } }
                val phase = fixture.getString("phase")
                if (phase == "draw" || phase == "retry") {
                    consumeReleased(fixture, api, vault, token, author)
                    return@use
                }
                if (phase == "blocked") {
                    val proxy = settings.copy(origin = fixture.getString("proxyOrigin"))
                    suspend fun scan() = outputDamage(api, vault, proxy, token, author, "web-pack", null)
                    val lost = runCatching { scan() }.exceptionOrNull()
                    check(lost is java.io.IOException && lost !is ApiRejected)
                    val denied = runCatching { scan() }.exceptionOrNull() as ApiRejected
                    assertEquals(404, denied.status)
                    assertEquals("not_found", denied.code)
                    return@use
                }
                if (fixture.getString("phase") == "released") {
                    val row = outputDamage(api, vault, settings, token, author, "web-pack", null)
                    val expected = fixture.getJSONObject("receipt")
                    assertEquals(expected.getString("positionId"), row.getString("positionId"))
                    assertEquals(expected.getString("outputLotId"), row.getString("lotId"))
                    assertEquals(expected.getString("handlingUnitId"), row.getString("handlingUnitId"))
                }
                val queue = readWorkshopQueue(api, settings, token, fixture.getString("source"), "operator")
                fun assigned(order: JSONObject) = queue.operations.single {
                    it.assignedToMe && it.orderId == order.getString("orderId") && it.operationId == order.getString("operationId")
                }.operationId
                val target = fixture.getJSONObject("target")
                val competing = fixture.getJSONObject("competing")
                val operation = assigned(target)
                val cached = criticalStart(api, vault, settings, token, author, operation, StartAction.Open, null)
                assertEquals(StartView("1", "kg", false, false), cached)
                val path = "/operations/$operation/critical-start"
                val body = api.request(settings.origin, path, token = token)
                assertEquals(target.getString("versionId"), body.getString("versionId"))
                body.remove("operationId")
                val proxy = checkNotNull(vault.settings())
                val live = if (phase == "released") checkNotNull(criticalStart(api, vault, proxy, token, author,
                    assigned(competing), StartAction.Check, null).live) else null
                val key = live?.requestId ?: UUID.randomUUID().toString()
                suspend fun reserve() = api.request(settings.origin, "/operations/${assigned(competing)}/critical-start",
                    "POST", JSONObject(body.toString()).put("versionId", competing.getString("versionId")), token, key)
                val damage = fixture.optBoolean("damage")
                val receipt = if (damage) {
                    registerDamage(fixture, api, vault, settings, token, author)
                    null
                } else (if (live == null) reserve() else {
                    val post = api.request(proxy.origin, "/__queue_probe").getJSONArray("criticalCheck").objects()
                        .single { it.getString("key") == key }
                    JSONObject(post.getString("receipt")).also { assertEquals(live.token, it.getString("confirmationToken")) }
                }).also {
                    check(!it.getBoolean("replayed") && it.has("confirmationToken"))
                    assertEquals(1, it.getJSONArray("reservationIds").length())
                }
                val retry = UUID.randomUUID().toString()
                repeat(3) { attempt ->
                    val refusal = runCatching {
                        if (attempt == 0) criticalStart(api, vault, settings, token, author, operation, StartAction.Check, null)
                        else api.request(settings.origin, path, "POST", body, token, retry)
                    }.exceptionOrNull() as ApiRejected
                    assertEquals(409, refusal.status)
                    assertEquals(if (damage) "quality_restricted" else "insufficient_quantity", refusal.code)
                }
                assertEquals(cached, criticalStart(api, vault, settings, token, author, operation, StartAction.Open, null))
                if (receipt == null) return@use
                val replay = reserve()
                check(replay.getBoolean("replayed") && !replay.has("confirmationToken"))
                for (field in listOf("startAuthorizationId", "reservationIds", "operationId", "versionId", "authorizedAt")) {
                    assertEquals(receipt.get(field).toString(), replay.get(field).toString())
                }
            }
        }
    }

    @Test fun changingVersionDoesNotCarryThePreviousBasisIntoALegacyOrder() {
        val legacy = JSONObject("""{"materials":[{"itemId":"x","quantityPerBatch":"100"}]}""")
        val current = JSONObject(legacy.toString()).put("recipeBasis", JSONObject("""{"mass":"1","unit":"кг"}"""))
        val requirements = mutableStateOf(current)
        compose.setContent {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                OrderPlanEditor(JSONObject().put("requirements", requirements.value), {},
                    listOf(CatalogItem("x", "X", "Сырьё", "raw", "г")), emptyList(), null,
                    editableSource = false, chief = true, enabled = true)
            }
        }
        compose.onNodeWithText("Норма на 1 кг").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("100").assertIsDisplayed()
        compose.runOnIdle { requirements.value = legacy }
        compose.onNodeWithText("Норма · базовая масса не указана").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("100").assertIsDisplayed()
        compose.onNodeWithText("Норма на 1 кг").assertDoesNotExist()
        compose.onNodeWithText("Количество на замес").assertDoesNotExist()
    }
}
