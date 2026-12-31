package ru.productionmf.v2

import android.os.Bundle
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsNotEnabled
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
import java.io.IOException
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
        var queue = TransferReceiptQueue(listOf(transfer), emptyList(), null)
        val role = mutableStateOf("supervisor")
        val network = MutableStateFlow(2L)
        val statuses = mutableStateOf(emptyList<TransferStatus>())
        val release = CompletableDeferred<Unit>()
        var reads = 0
        val sent = mutableListOf<TransferReceiptCommand>()
        fun count(text: String) = compose.onAllNodesWithText(text).fetchSemanticsNodes().size
        fun await(text: String) = compose.waitUntil(40_000) { count(text) == 1 }
        val description = "Прокол после получения"
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                activity.setContent {
                    Column(Modifier.verticalScroll(rememberScrollState())) {
                        key(role.value) {
                            TransferReceiptScreen(statuses.value, network, {
                                reads++
                                if (statuses.value.isNotEmpty()) release.await()
                                queue
                            }, { command ->
                                sent.add(command)
                                if (refresh && sent.size == 1) {
                                    val saved = org.json.JSONArray(listOf(command.key, "1", "3", description)).toString()
                                    val pending = checkNotNull(transfer.target).copy(isolated = "8", revision = "2", pending = saved)
                                    queue = queue.copy(transfers = listOf(transfer.copy(target = pending)))
                                    throw IOException("ACK")
                                }
                                "applied"
                            })
                        }
                    }
                }
            }
            val open = "Повреждение · R3-60"
            val field = "Повреждено дополнительно"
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
            val retained = count(field) == 1 && count("3") == 1 && count(description) == 1
            mark("held retained=$retained reads=$reads")
            assertTrue("Open damage form must remain mounted during status refresh", retained)
            if (refresh) compose.onNodeWithText("Изолировать").assertIsNotEnabled()
            release.complete(Unit)
            await(open)
            await(field)
            await("3")
            await(description)
            mark("restored")
            compose.onNodeWithText("Изолировать").assertIsEnabled().performClick()
            mark("submit")
            if (refresh) {
                val replay = "Повторить с тем же ID · R3-60"
                await(replay)
                assertEquals(0, count(field))
                val confirmed = checkNotNull(transfer.target).copy(isolated = "8", revision = "2")
                queue = queue.copy(transfers = listOf(transfer.copy(target = confirmed)))
                compose.onNodeWithText(replay).performScrollTo().performClick()
                mark("replay")
            }
            await("Повреждение зарегистрировано.")
            assertEquals(0, count(field))
            assertEquals(if (refresh) 2 else 1, sent.size)
            assertTrue(sent.all { it.damageOnly && it.key == sent.first().key &&
                it.amounts == ReceiptAmounts("58", "3", description) && it.transfer.target?.revision == "1" })
            if (refresh) {
                await(open)
                compose.onNodeWithText(open).performScrollTo().performClick()
                await(field)
                compose.onNodeWithText(field).performTextReplacement("3")
                await("3")
                compose.runOnIdle { role.value = "operator" }
                await(open)
                assertEquals(0, count(field))
                assertEquals(0, count("3"))
                assertEquals(2, sent.size)
                mark("role-changed")
            }
            compose.waitForIdle()
            mark("dialog-closed")
        }
        mark("activity-closed")
    }
}
