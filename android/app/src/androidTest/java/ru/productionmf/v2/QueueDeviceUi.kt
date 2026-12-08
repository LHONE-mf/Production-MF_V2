package ru.productionmf.v2

import android.app.UiAutomation
import android.os.Bundle
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction
import org.junit.Assert.assertTrue

// Drive the installed app through Android accessibility with its normal Compose recomposer.
internal class QueueDeviceUi(private val automation: UiAutomation, private val packageName: String) {
    fun await(text: String) {
        waitFor(text) { it.matches(text) }
    }

    fun awaitGone(text: String) {
        val deadline = SystemClock.uptimeMillis() + 40_000
        do {
            val nodes = activeNodes()
            if (nodes.isNotEmpty() && nodes.none { it.matches(text) }) return
            SystemClock.sleep(100)
        } while (SystemClock.uptimeMillis() < deadline)
        throw AssertionError("Текст не исчез: $text")
    }

    fun assertMissing(text: String, substring: Boolean = false) {
        for (direction in listOf(AccessibilityAction.ACTION_SCROLL_BACKWARD, AccessibilityAction.ACTION_SCROLL_FORWARD)) {
            val deadline = SystemClock.uptimeMillis() + 10_000
            do {
                val nodes = activeNodes()
                assertTrue("Активное окно приложения недоступно", nodes.isNotEmpty())
                assertTrue("Не ожидался текст: $text", nodes.none { it.matches(text, substring) })
                if (!scroll(nodes, direction)) break
                assertTrue("Не удалось проверить всю прокручиваемую область: $text", SystemClock.uptimeMillis() < deadline)
            } while (true)
        }
    }

    fun press(text: String) {
        act(text, AccessibilityNodeInfo.ACTION_CLICK)
    }

    fun type(label: String, value: String) {
        val arguments = Bundle().apply {
            putString(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value)
        }
        act(label, AccessibilityNodeInfo.ACTION_SET_TEXT, arguments)
    }

    fun back() {
        assertTrue("Не выполнено действие «Назад»", automation.performGlobalAction(
            android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_BACK))
    }

    private fun act(text: String, action: Int, arguments: Bundle? = null) {
        waitFor(text) { node ->
            node.matches(text) && generateSequence(node) { it.parent }
                .firstOrNull { it.isEnabled && it.actionList.any { candidate -> candidate.id == action } }
                ?.performAction(action, arguments) == true
        }
    }

    private fun waitFor(text: String, condition: (AccessibilityNodeInfo) -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + 40_000
        var forward = true
        do {
            val nodes = activeNodes()
            if (nodes.any(condition)) return
            if (nodes.none { it.matches(text) }) {
                val direction = if (forward) AccessibilityAction.ACTION_SCROLL_FORWARD
                    else AccessibilityAction.ACTION_SCROLL_BACKWARD
                if (scroll(nodes, direction)) continue
                forward = !forward
            }
            SystemClock.sleep(100)
        } while (SystemClock.uptimeMillis() < deadline)
        throw AssertionError("Элемент недоступен: $text")
    }

    private fun scroll(nodes: List<AccessibilityNodeInfo>, direction: AccessibilityAction): Boolean {
        val scroller = nodes.lastOrNull { it.isScrollable && direction in it.actionList } ?: return false
        if (!scroller.performAction(direction.id)) return false
        // Allow the accessibility tree to follow the system scroll animation.
        SystemClock.sleep(250)
        return true
    }

    private fun activeNodes(): List<AccessibilityNodeInfo> {
        val root = automation.rootInActiveWindow?.takeIf { it.packageName?.toString() == packageName }
            ?: return emptyList()
        return buildList { addVisible(root) }
    }

    private fun MutableList<AccessibilityNodeInfo>.addVisible(node: AccessibilityNodeInfo) {
        if (node.isVisibleToUser) add(node)
        for (index in 0 until node.childCount) {
            node.getChild(index)?.let { addVisible(it) }
        }
    }

    private fun AccessibilityNodeInfo.matches(expected: String, substring: Boolean = false): Boolean {
        return listOf(text, contentDescription).any {
            if (substring) it?.contains(expected) == true else it?.toString() == expected
        }
    }
}
