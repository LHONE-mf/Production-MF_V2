package ru.productionmf.v2

import android.os.Bundle
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import java.util.Timer
import kotlin.concurrent.schedule

class ReceiptRefreshTest {
    @OptIn(ExperimentalTestApi::class)
    @get:Rule val compose = createEmptyComposeRule(effectContext = StandardTestDispatcher())

    private fun trace(step: String) {
        InstrumentationRegistry.getInstrumentation().sendStatus(2, Bundle().apply { putString("receiptProbe", step) })
    }

    @Test fun damageDuringStatusRefresh() {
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
            exercise(false)
            exercise(true)
        } finally {
            timer.cancel()
        }
    }

    private fun exercise(refresh: Boolean) {
        fun mark(step: String) = trace("refresh=$refresh $step")
        val transfer = IncomingTransfer("transfer", "event", "operation", "site", "А", "1", "R3-60", "R3-v4",
            "Сырьё 3", "60 г", "А", "master", true, null,
            DamageTarget("position", "location", "receipt", "1", "58", "5"), "Резерв 0 · доступно 53 г")
        val queue = TransferReceiptQueue(listOf(transfer), emptyList(), null)
        val network = MutableStateFlow(2L)
        val statuses = mutableStateOf(emptyList<TransferStatus>())
        val release = CompletableDeferred<Unit>()
        var reads = 0
        val sent = mutableListOf<TransferReceiptCommand>()
        fun count(text: String) = compose.onAllNodesWithText(text).fetchSemanticsNodes().size
        fun await(text: String) = compose.waitUntil(40_000) { count(text) == 1 }
        var retained = false
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                activity.setContent {
                    Column(Modifier.verticalScroll(rememberScrollState())) {
                        TransferReceiptScreen(statuses.value, network, {
                            reads++
                            if (statuses.value.isNotEmpty()) release.await()
                            queue
                        }, { sent.add(it); "applied" })
                    }
                }
            }
            val open = "Повреждение · R3-60"
            val field = "Повреждено дополнительно"
            val description = "Прокол после получения"
            await(open)
            compose.onNodeWithText(open).performScrollTo()
            mark("scroll")
            compose.onNodeWithText(open).assertIsEnabled().performClick()
            mark("click")
            await(field)
            mark("dialog")
            compose.onNodeWithText(field).performTextReplacement("3")
            await("3")
            mark("quantity")
            compose.onNodeWithText("Описание повреждения").performTextReplacement(description)
            await(description)
            mark("description")
            if (refresh) {
                compose.runOnIdle { statuses.value = listOf(TransferStatus("event", "applied", null)) }
                await("Загрузка отправок…")
            }
            retained = count(field) == 1 && count("3") == 1 && count(description) == 1
            mark("held retained=$retained reads=$reads")
            release.complete(Unit)
            await(open)
            await(field)
            await("3")
            await(description)
            mark("restored")
            compose.onNodeWithText("Изолировать").assertIsEnabled().performClick()
            mark("submit")
            await("Повреждение зарегистрировано.")
            assertEquals(0, count(field))
            assertTrue(sent.single().damageOnly)
            assertEquals(ReceiptAmounts("58", "3", description), sent.single().amounts)
            compose.waitForIdle()
            mark("dialog-closed")
        }
        mark("activity-closed")
        assertTrue("Open damage form must remain mounted during status refresh", retained)
    }
}
