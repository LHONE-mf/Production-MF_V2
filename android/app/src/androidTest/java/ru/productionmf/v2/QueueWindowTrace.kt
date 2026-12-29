package ru.productionmf.v2

import android.app.UiAutomation
import android.graphics.Rect
import android.os.Build
import android.os.SystemClock
import android.util.Log
import android.view.accessibility.AccessibilityNodeInfo
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.lifecycleScope
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.take
import org.junit.Assert.assertEquals

// Capture the synthetic app window before ActivityScenario tears it down.
internal class QueueWindowTrace(private val scenario: ActivityScenario<MainActivity>) {
    private val automation: UiAutomation get() = InstrumentationRegistry.getInstrumentation().uiAutomation

    // Observe access invalidation and route changes even between two accessibility samples.
    fun watchReceipts(): Job {
        lateinit var watch: Job
        scenario.onActivity { activity ->
            val model = ViewModelProvider(activity)[FoundationModel::class.java]
            val session = model.queueSessionIdentity
            watch = model.state.combine(model.queueNetworkChanges) { state, network ->
                "page=${state.page} role=${state.profile?.role} sites=${state.profile?.workshops?.size} " +
                    "sameSession=${session === model.queueSessionIdentity} network=$network synced=${state.receiptNetwork} " +
                    "statuses=${state.transferStatuses.size} syncError=${state.syncError != null}"
            }.distinctUntilChanged().take(20).onEach { Log.i(TAG, "receipt $it") }.launchIn(activity.lifecycleScope)
        }
        return watch
    }

    fun checkReturn(label: String, expected: Page, close: () -> Unit, verify: () -> Unit) =
        observe(label) {
            val dialog = activeRoot()?.windowId
            Log.i(TAG, "$label closing window=$dialog")
            close()
            val start = SystemClock.uptimeMillis()
            var samples = 0
            var ready = false
            do {
                val root = activeRoot()
                scenario.onActivity { activity ->
                    val state = ViewModelProvider(activity)[FoundationModel::class.java].state.value
                    val lifecycle = activity.lifecycle.currentState
                    val focused = activity.hasWindowFocus()
                    ready = lifecycle == Lifecycle.State.RESUMED && focused &&
                        root != null && root.windowId != dialog && root.isVisibleToUser &&
                        root.packageName.toString() == activity.packageName
                    if (samples == 0 || ready) {
                        Log.i(TAG, "$label activity=${activity.hashCode()} $lifecycle focus=$focused page=${state.page} " +
                            "window=${root?.windowId} package=${root?.packageName} visible=${root?.isVisibleToUser} " +
                            "elapsed=${SystemClock.uptimeMillis() - start}ms")
                    }
                    assertEquals(expected, state.page)
                }
                if (ready) break
                samples++
                SystemClock.sleep(100)
            } while (SystemClock.uptimeMillis() - start < 5_000)
            check(ready) { "$label did not return to a focused, resumed application window" }
            verify()
        }

    fun observe(label: String, action: () -> Unit) {
        try {
            action()
            Log.i(TAG, "$label verified")
        } catch (failure: Throwable) {
            runCatching {
                val root = activeRoot()
                Log.e(TAG, "$label failed window=${root?.windowId} package=${root?.packageName}")
                if (root != null && root.packageName.toString() == InstrumentationRegistry.getInstrumentation().targetContext.packageName) {
                    dump(root, "0")
                }
                Log.e(TAG, "$label scenario=${scenario.state}")
                scenario.onActivity { activity ->
                    val state = ViewModelProvider(activity)[FoundationModel::class.java].state.value
                    Log.e(TAG, "$label focus=${activity.hasWindowFocus()} page=${state.page} role=${state.profile?.role} busy=${state.busy} status=${state.status} error=${state.error != null}")
                }
            }.exceptionOrNull()?.let { failure.addSuppressed(it) }
            throw failure
        }
    }

    private fun activeRoot(): AccessibilityNodeInfo? {
        if (Build.VERSION.SDK_INT >= 33) automation.clearCache()
        return automation.rootInActiveWindow
    }

    private fun dump(node: AccessibilityNodeInfo, path: String) {
        val bounds = Rect().also { node.getBoundsInScreen(it) }
        val text = if (node.isPassword || node.isEditable) "[redacted]" else "${node.text} ${node.contentDescription}"
        Log.e(TAG, "$path ${node.className} ${bounds.toShortString()} visible=${node.isVisibleToUser} " +
            "scroll=${node.isScrollable} ${text.replace('\n', ' ')}")
        for (i in 0 until node.childCount) node.getChild(i)?.let { dump(it, "$path.$i") }
    }

    private companion object { const val TAG = "MFQueueWindow" }
}
