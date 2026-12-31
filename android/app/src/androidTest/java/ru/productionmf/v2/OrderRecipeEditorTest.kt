package ru.productionmf.v2

import android.util.Base64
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

    @Test fun approvedSuspensionStart() {
        val value = InstrumentationRegistry.getArguments().getString("mfFollowOn")
        assumeNotNull(value)
        val fixture = JSONObject(String(Base64.decode(checkNotNull(value), Base64.DEFAULT), Charsets.UTF_8))
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val vault = Vault(app)
        val settings = checkNotNull(vault.settings()).copy(origin = fixture.getString("origin"))
        val token = checkNotNull(vault.session())
        val author = fixture.getString("first")
        val target = fixture.getJSONObject("target")
        val competing = fixture.getJSONObject("competing")
        runBlocking {
            WifiApi(app).use { api ->
                // Wait for Wi-Fi and default route callbacks before the queue snapshots the revision.
                withTimeout(10_000) { api.networkChanges.first { it >= 2L } }
                val queue = readWorkshopQueue(api, settings, token, fixture.getString("source"), "operator")
                fun assigned(order: JSONObject) = queue.operations.single {
                    it.assignedToMe && it.orderId == order.getString("orderId") && it.operationId == order.getString("operationId")
                }.operationId
                val operation = assigned(target)
                val cached = criticalStart(api, vault, settings, token, author, operation, StartAction.Open, null)
                assertEquals(StartView("1", "kg", false, false), cached)
                val path = "/operations/$operation/critical-start"
                val body = api.request(settings.origin, path, token = token)
                assertEquals(target.getString("versionId"), body.getString("versionId"))
                body.remove("operationId")
                val key = UUID.randomUUID().toString()
                suspend fun reserve() = api.request(settings.origin, "/operations/${assigned(competing)}/critical-start",
                    "POST", JSONObject(body.toString()).put("versionId", competing.getString("versionId")), token, key)
                val damage = fixture.optBoolean("damage")
                val receipt = if (damage) {
                    val code = "web-pack"
                    val report = outputDamage(api, vault, settings, token, author, code, null)
                    assertEquals(fixture.getString("positionId"), report.getString("positionId"))
                    assertEquals("1", report.getString("quantity"))
                    assertEquals("kg", report.getString("unit"))
                    report.put("key", key).put("reason", "Трещина корпуса")
                    val owner = outputDamageOwner(settings, author, code)
                    // Reopen the encrypted command both before delivery and after commit without local ACK.
                    repeat(2) {
                        vault.rememberDamage(owner, report.toString())
                        val reopened = outputDamage(api, vault, settings, token, author, code, null)
                        assertEquals(key, reopened.getString("key"))
                        outputDamage(api, vault, settings, token, author, code, reopened)
                        check(vault.pendingDamage(owner) == null)
                    }
                    null
                } else reserve().also {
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
