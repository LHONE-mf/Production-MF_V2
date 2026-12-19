package ru.productionmf.v2

import android.util.Base64
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.lifecycle.ViewModelProvider
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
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
            val card = checkNotNull(home.techCards).cards.single()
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
            compose.onAllNodesWithText("Подготовить новую версию")[1].performScrollTo().performClick()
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
            val refreshed = ready(Page.TechCards) { it.techCards?.cards?.singleOrNull()?.let { current ->
                current.getString("headVersionId") != card.getString("headVersionId")
            } == true }
            val saved = checkNotNull(refreshed.techCards).cards.single()
            assertEquals(card.getString("cardId"), saved.getString("cardId"))
            assertEquals(versions.last().getString("versionId"), saved.getString("defaultPublishedVersionId"))
            val history = saved.getJSONArray("versions").objects()
            assertEquals(original, canonicalOrderPlan(JSONArray(history.drop(1))))
            val head = history.first()
            assertEquals(saved.getString("headVersionId"), head.getString("versionId"))
            assertEquals(card.getString("headVersionId"), head.getString("baseVersionId"))
            assertEquals("draft", head.getString("status"))
            assertEquals(versions.first().getString("authorId"), head.getString("authorId"))
            expected.take(3).forEach { it.put("quantityPerBatch", "102") }
            assertEquals(canonicalOrderPlan(JSONArray(expected)), canonicalOrderPlan(materials(head)))
        }
    }
}
