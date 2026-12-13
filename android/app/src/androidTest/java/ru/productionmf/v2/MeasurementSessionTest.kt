package ru.productionmf.v2

import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class MeasurementSessionTest {
    @get:Rule val compose = createComposeRule()

    @Test fun delayedReceiptCannotAppearInAnotherSessionOnTheSameOperation() {
        val employee = mutableStateOf("first")
        val pending = MeasurementInput("version", "start", "original", "Проба", "0.0100", "test")
        val sending = CompletableDeferred<Unit>()
        val reply = CompletableDeferred<Unit>()
        val returned = CompletableDeferred<Unit>()
        compose.setContent {
            key(employee.value) {
                MeasurementControls("operation", "Замес") { _, input ->
                    if (input == null) MeasurementView(pending) else withContext(NonCancellable) {
                        sending.complete(Unit)
                        reply.await()
                        returned.complete(Unit)
                        MeasurementView(input, "2026-01-01T10:00:00Z")
                    }
                }
            }
        }
        try {
            compose.onNodeWithText("Измерение · Замес").performClick()
            compose.onNodeWithText("Повторить измерение").performClick()
            compose.runOnIdle { assertTrue(sending.isCompleted); employee.value = "second" }
            compose.waitForIdle()
            reply.complete(Unit)
            compose.waitUntil(5_000) { returned.isCompleted }
            compose.waitForIdle()
            compose.onNodeWithText("Измерение подтверждено сервером").assertDoesNotExist()
            compose.onNodeWithText("0.0100").assertDoesNotExist()
            compose.onNodeWithText("Повторить измерение").assertDoesNotExist()
        } finally {
            reply.complete(Unit)
        }
    }
}
