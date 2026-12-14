package ru.productionmf.v2

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.withContext
import org.junit.Assume.assumeNotNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import org.json.JSONArray
import org.json.JSONObject

@RunWith(AndroidJUnit4::class)
class OperatorQueueSessionTest {
    @Test fun supervisorJournalFollowsServerIdsAndDropsLateHistory() {
        assumeNotNull(InstrumentationRegistry.getArguments().getString("mfOperatorQueueFixture"))
        val operation = mutableStateOf("A")
        val session = mutableStateOf(1)
        val waiting = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val finished = CompletableDeferred<Unit>()
        fun reading(id: String, name: String, code: String, value: String) = JSONObject()
            .put("measurementId", id).put("parameter", name).put("mixingIndicator", code)
            .put("value", value).put("unit", "test").put("sampleContext", JSONObject())
            .put("authorId", id).put("occurredAt", "2026-12-14T08:00:00Z")
        val correction = JSONObject().put("oldValue", "2").put("newValue", "2.0100")
            .put("authorId", "c").put("occurredAt", "2026-12-14T08:01:00Z").put("reason", "Опечатка")
        val data = JSONObject().put("operationId", "A").put("versionId", "v").put("operationStatus", "Операция не закрыта")
            .put("latestMeasurementIds", JSONObject().put("viscosity", "c").put("density", "b"))
            .put("missingMixingIndicators", JSONArray().put("grind_fineness").put("dry_solids_fraction"))
            .put("measurements", JSONArray().put(reading("a", "Проба", "viscosity", "1"))
                .put(reading("b", "Проба", "density", "1.200"))
                .put(reading("c", "Другое имя", "viscosity", "2.0100").put("corrections", JSONArray().put(correction))))
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                activity.setContent {
                    key(session.value) {
                        SupervisorMeasurements(operation.value, "v", operation.value) { id ->
                            if (id == "B") withContext(NonCancellable) {
                                waiting.complete(Unit)
                                release.await()
                                finished.complete(Unit)
                            }
                            JSONObject(data.toString()).put("operationId", id)
                        }
                    }
                }
            }
            try {
                await("Журнал замеса · A")
                compose.onNodeWithText("Журнал замеса · A").performClick()
                await("Последние замеры на момент запроса")
                fun contains(text: String) = compose.onNodeWithText(text, substring = true)
                contains("Вязкость · Другое имя — 2.0100 test\nАвтор c").assertExists()
                contains("Плотность · Проба — 1.200 test\nАвтор b").assertExists()
                contains("Вязкость · Проба — 1 test").assertDoesNotExist()
                contains("Исправление 2 → 2.0100 test\nОпечатка · Автор c").assertExists()
                contains("Тонкость помола, Доля сухого остатка").assertExists()
                compose.runOnIdle { operation.value = "B" }
                await("Журнал замеса · B")
                contains("Исправление").assertDoesNotExist()
                compose.onNodeWithText("Журнал замеса · B").performClick()
                compose.waitUntil(8_000) { waiting.isCompleted }
                compose.runOnIdle { session.value++ }
                compose.waitForIdle()
                release.complete(Unit)
                compose.waitUntil(8_000) { finished.isCompleted }
                compose.waitForIdle()
                contains("История измерений").assertDoesNotExist()
                contains("Опечатка").assertDoesNotExist()
            } finally {
                release.complete(Unit)
            }
        }
    }

    @OptIn(ExperimentalTestApi::class)
    @get:Rule
    val compose = createEmptyComposeRule(effectContext = StandardTestDispatcher())

    private fun await(text: String) {
        compose.waitUntil("Ожидался текст: $text", 40_000) {
            compose.onAllNodesWithText(text).fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
        }
    }

    @Test fun delayedResultCannotRestoreAnAssignmentAfterChangingSession() {
        assumeNotNull(InstrumentationRegistry.getArguments().getString("mfOperatorQueueFixture"))
        val waiting = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val finished = CompletableDeferred<Unit>()
        val workshops = listOf(QueueWorkshop("a", "Участок А"))
        val hold = AtomicBoolean(false)
        val reads = AtomicInteger()
        val network = MutableStateFlow(0L)
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                activity.setContent {
                    var first by remember { mutableStateOf(true) }
                    Column {
                        Button(onClick = { first = false }) { Text("Сменить тестовую сессию") }
                        val current = first
                        key(current) {
                            WorkshopQueueScreen(Profile(if (current) "А" else "Б", "operator", emptyList()), network) {
                                reads.incrementAndGet()
                                if (current && hold.get()) withContext(NonCancellable) {
                                    waiting.complete(Unit)
                                    release.await()
                                    finished.complete(Unit)
                                }
                                OperatorQueueSnapshot(workshops, "a", listOf(QueueOperation("Выданная стадия", "ПЗ-А", current)))
                            }
                        }
                    }
                }
            }
            try {
                await("Назначено вам")
                compose.runOnIdle { org.junit.Assert.assertEquals(1, reads.get()) }
                hold.set(true)
                compose.onNodeWithText("Обновить очередь").performClick()
                compose.waitUntil(8_000) { waiting.isCompleted }
                await("Загрузка очереди…")
                compose.onNodeWithText("Сменить тестовую сессию").performClick()
                await("Выданная стадия")
                compose.onNodeWithText("Назначено вам").assertDoesNotExist()
                release.complete(Unit)
                compose.waitUntil(8_000) { finished.isCompleted }
                compose.waitForIdle()
                compose.onNodeWithText("Назначено вам").assertDoesNotExist()
            } finally {
                release.complete(Unit)
            }
        }
    }
}
