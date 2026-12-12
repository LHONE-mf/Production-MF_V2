package ru.productionmf.v2

import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class MaterialRetryTest {
    @get:Rule val compose = createComposeRule()

    @Test fun repeatedCapabilitiesBetweenCommitAndDisplayKeepTheReceipt() {
        val filter = CapabilityFilter()
        val revision = MutableStateFlow(0L)
        fun report(wifi: Boolean) {
            if (filter.changed(1, wifi, false)) revision.value++
        }
        report(true)
        val posts = mutableListOf<String>()
        val reply = CompletableDeferred<MaterialRequestReceipt>()
        val target = MaterialRequestTarget("order", "version", "operation", "workshop")
        compose.setContent {
            val network by revision.collectAsState()
            var key by remember { mutableStateOf<String?>("original") }
            MaterialRequestDialog(target, revision, network, available = true,
                request = { _, retry ->
                    if (retry == null) null else {
                        posts += retry
                        reply.await()
                    }
                },
                unresolvedKey = key, updateKey = { key = it }, close = {})
        }
        compose.onNodeWithText("Повторить отправку").performClick()
        compose.runOnIdle { assertEquals(listOf("original"), posts) }
        report(true)
        compose.waitForIdle()
        reply.complete(MaterialRequestReceipt("test", listOf(RequestedMaterial("item", "8", "kg"))))
        compose.onNodeWithText("item · 8 kg").assertIsDisplayed()
        report(false)
        compose.onNodeWithText("item · 8 kg").assertDoesNotExist()
        compose.runOnIdle { assertEquals(listOf("original"), posts) }
    }
}
