package ru.productionmf.v2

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
