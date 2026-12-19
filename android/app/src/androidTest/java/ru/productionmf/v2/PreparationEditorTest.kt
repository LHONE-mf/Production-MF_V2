package ru.productionmf.v2

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class PreparationEditorTest {
    @get:Rule val compose = createComposeRule()
    private val items = listOf(CatalogItem("a", "A", "Первый", "raw", "г"), CatalogItem("b", "B", "Второй", "raw", "г"))

    @Test fun cardVersion() = checkEditor(card = true)
    @Test fun orderVersion() = checkEditor(card = false)

    private fun checkEditor(card: Boolean) {
        val source = mutableStateOf<JSONObject?>(null)
        var saved: JSONObject? = null
        compose.setContent {
            source.value?.let { requirements ->
                key(requirements) {
                    Column(Modifier.verticalScroll(rememberScrollState())) {
                        if (card) {
                            TechCardEditor(TechCardEdit("card", "v1", requirements), items, false, {}) { _, body -> saved = body }
                        } else {
                            ProductionOrderScreen(true, false, items, null) { path, body, _, receive ->
                                val order = JSONObject("""{"orderId":"order","number":"1","title":"Проба","version":1,"status":"approved","currentVersionId":"v1"}""")
                                when (path) {
                                    ordersPath -> receive(JSONObject().append("orders", order))
                                    "$ordersPath/order" -> {
                                        val snapshot = JSONObject("""{"title":"Проба","description":""}""")
                                            .put("plan", JSONObject().put("requirements", requirements))
                                        val version = JSONObject("""{"versionId":"v1","version":1,"cardWithdrawn":false}""").put("snapshot", snapshot)
                                        receive(order.append("versions", version))
                                    }
                                    "$ordersPath/order/versions" -> saved = checkNotNull(body)
                                    else -> error(path)
                                }
                            }
                        }
                    }
                }
            }
        }
        fun tap(text: String) = compose.onNodeWithText(text).performScrollTo().performClick()
        for (flag in listOf(true, false, null)) for (replace in listOf(false, true)) {
            val row = JSONObject("""{"itemId":"a","quantityPerBatch":"100"}""").putOpt("preparationRequired", flag)
            val original = row.toString()
            compose.runOnIdle {
                saved = null
                source.value = JSONObject().append("materials", row)
            }
            if (!card) {
                tap("Загрузить ПЗ по Wi-Fi")
                tap("1 · Проба")
                tap("Изменить требования")
            }
            compose.onNodeWithText("100").performScrollTo().performTextReplacement("101")
            if (replace) {
                tap(if (card) "A · Первый" else "Материал: Первый · г")
                compose.onNodeWithText(if (card) "B · Второй" else "Второй · г").performClick()
            }
            compose.onNodeWithText("Причина изменения").performScrollTo().performTextReplacement("Проверка")
            tap(if (card) "Сохранить черновик по Wi-Fi" else "Сохранить версию")
            compose.runOnIdle {
                val body = checkNotNull(saved)
                assertEquals("v1", body.getString("baseVersionId"))
                val plan = if (card) body else body.getJSONObject("plan")
                val material = plan.getJSONObject("requirements").getJSONArray("materials").getJSONObject(0)
                assertEquals(if (replace) "b" else "a", material.getString("itemId"))
                assertEquals("101", material.getString("quantityPerBatch"))
                assertEquals(if (replace) null else flag, material.opt("preparationRequired"))
                assertEquals(original, row.toString())
            }
        }
    }
}
