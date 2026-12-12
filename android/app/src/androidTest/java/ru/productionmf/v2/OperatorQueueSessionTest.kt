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

@RunWith(AndroidJUnit4::class)
class OperatorQueueSessionTest {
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
