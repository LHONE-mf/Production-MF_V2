package ru.productionmf.v2

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import kotlinx.coroutines.CompletableDeferred
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import java.io.IOException

class RemainingCoverageTest {
    @get:Rule val compose = createComposeRule()

    private val source = RemainingBasis("mix", "version", "start", "A", "draw", "0", "kg")
    private val sources = listOf(source, source.copy(pack = "B", event = "second"))
    private val field = "missingConfirmationHandlingUnitIds"
    private val unknown = "Статус подтверждений неизвестен"
    private val complete = "Все использованные упаковки подтверждены. Это не разрешение на закрытие."

    @Test fun anotherOperatorsConfirmationCannotCreateMyReceipt() {
        val refresh = mutableStateOf(0)
        val reply = CompletableDeferred<JSONObject>()
        var reads = 0
        compose.setContent {
            RemainingControls("mix", "Замес", refresh.value) { _, action ->
                assertEquals(RemainingAction.Open, action)
                val response = when (++reads) {
                    1 -> JSONObject() // older server
                    2 -> JSONObject().put(field, JSONArray().put("B"))
                    else -> reply.await()
                }
                RemainingView(sources, response.remainingCoverage(sources), emptyList())
            }
        }
        compose.onNodeWithText("Остаток · Замес").performClick()
        compose.onNodeWithText(unknown).assertExists()
        compose.onNodeWithText(complete).assertDoesNotExist()
        compose.onNodeWithText("Выберите упаковку по её идентификатору").assertExists()
        compose.runOnIdle { refresh.value++ }
        compose.onNodeWithText("Требует подтверждения · B").assertExists()
        compose.onNodeWithText("Требует подтверждения · A").assertDoesNotExist()
        compose.runOnIdle { refresh.value++ }
        compose.onNodeWithText(unknown).assertExists()
        compose.onNodeWithText("Требует подтверждения · B").assertDoesNotExist()
        reply.complete(JSONObject().put(field, JSONArray()))
        compose.onNodeWithText(complete).assertExists()
        compose.onNodeWithText("На этом устройстве ваших квитанций нет").assertExists()
        compose.onNodeWithText("Остаток подтверждён сервером").assertDoesNotExist()
        compose.runOnIdle { assertEquals(3, reads) }
    }

    @Test fun failedRefreshInvalidatesOnlyCoverage() {
        val refresh = mutableStateOf(0)
        val pending = RemainingView.Pending("key", "B", "1 kg", "time")
        val saved = RemainingView.Confirmed("A", "0 kg", "original")
        compose.setContent {
            RemainingControls("mix", "Замес", refresh.value) { _, action ->
                assertEquals(RemainingAction.Open, action)
                if (refresh.value > 0) throw IOException()
                RemainingView(sources, emptyList(), listOf(saved), pending)
            }
        }
        compose.onNodeWithText("Остаток · Замес").performClick()
        compose.onNodeWithText(complete).assertExists()
        compose.onNodeWithText("Повторить подтверждение").assertExists()
        compose.runOnIdle { refresh.value++ }
        compose.onNodeWithText(unknown).assertExists()
        compose.onNodeWithText(complete).assertDoesNotExist()
        compose.onNodeWithText("Повторить подтверждение").assertExists()
        compose.onNodeWithText("Квитанция original").assertExists()
    }
}
