package ru.productionmf.v2

import android.util.Base64
import androidx.compose.ui.test.performClick
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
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
