package ru.productionmf.v2

import android.app.Application
import android.app.UiAutomation
import android.os.ParcelFileDescriptor
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue

// A newly published profile can expose actions before the first sync for this session finishes.
internal fun FoundationModel.queueReady(role: String): Boolean {
    val current = state.value
    return current.page == Page.WorkshopQueue && current.profile?.role == role && !current.busy &&
        current.syncError == null && current.receiptNetwork == queueNetworkChanges.value
}

// Drive the installed app through Android accessibility with its normal Compose recomposer.
internal class QueueDeviceUi(private val automation: UiAutomation, private val packageName: String) {
    fun wifi(enabled: Boolean) {
        val action = if (enabled) "enable" else "disable"
        val command = automation.executeShellCommand("svc wifi $action")
        ParcelFileDescriptor.AutoCloseInputStream(command).use { it.readBytes() }
    }

    fun awaitTestServer(application: Application, origin: String) = runBlocking {
        WifiApi(application).use { api ->
            kotlinx.coroutines.withTimeout(45_000) {
                while (true) {
                    try {
                        assertEquals("test", api.request(origin, "/environment").getString("environment"))
                        // Android can still change the default route after the first successful probe.
                        val revision = api.networkChanges.value
                        val changed = kotlinx.coroutines.withTimeoutOrNull(3_000) {
                            api.networkChanges.first { it != revision }
                        }
                        if (changed != null) continue
                        assertEquals("test", api.request(origin, "/environment").getString("environment"))
                        if (api.networkChanges.value == revision) break
                    } catch (_: WifiUnavailable) {
                        kotlinx.coroutines.delay(250)
                    } catch (error: java.io.IOException) {
                        if (error is ApiRejected || error is javax.net.ssl.SSLException) throw error
                        kotlinx.coroutines.delay(250)
                    }
                }
            }
        }
    }

    fun await(text: String, ready: () -> Boolean = { true }) {
        waitFor(text) { it.matches(text) && ready() }
    }

    fun awaitUnique(text: String) {
        waitFor(text, unique = true) { it.matches(text) }
    }

    fun awaitContaining(text: String) {
        waitFor(text) { it.matches(text, substring = true) }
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

    fun assertMissing(vararg labels: String, substring: Boolean = false) {
        for (direction in listOf(AccessibilityAction.ACTION_SCROLL_BACKWARD, AccessibilityAction.ACTION_SCROLL_FORWARD)) {
            val deadline = SystemClock.uptimeMillis() + 10_000
            do {
                val nodes = activeNodes()
                assertTrue("Активное окно приложения недоступно", nodes.isNotEmpty())
                for (text in labels) {
                    assertTrue("Не ожидался текст: $text", nodes.none { it.matches(text, substring) })
                }
                if (!scroll(nodes, direction)) break
                assertTrue("Не удалось проверить всю прокручиваемую область: ${labels.joinToString()}", SystemClock.uptimeMillis() < deadline)
            } while (true)
        }
    }

    fun press(text: String) {
        act(text, AccessibilityNodeInfo.ACTION_CLICK)
        automation.waitForIdle(100, 5_000)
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

    private fun waitFor(text: String, unique: Boolean = false, condition: (AccessibilityNodeInfo) -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + 40_000
        val observed = mutableSetOf<String>()
        val last = mutableListOf<String>()
        val markers = listOf("Вход сотрудника", "Главный экран", "Очередь участка", "На главный экран", "Загрузка очереди…",
            "Запрос материалов для замеса", "Повторить отправку", "Отправка запроса…",
            "Не удалось получить ответ по Wi-Fi.", "Ожидание актуальной очереди участка…",
            "Не удалось прочитать квитанцию.", "Проверить квитанцию", "Закрыть",
            "Б · Пусто", "Выбран участок · Б · Пусто", "Участок больше не закреплён за вами.",
            "Подтвердите полномочия по Wi-Fi", "Выдано", "Назначено вам", "Обновить очередь", "На этот участок пока ничего не выдано.",
            "Параметры запуска · Учебная стадия high", "Партия: 1 kg",
            "Проверить допуск онлайн", "Восстановить квитанцию", "Подтвердить старт онлайн",
            "Очередь участка недоступна. Проверьте права или войдите заново.",
            "Очередь участка доступна при подключении к серверу по Wi-Fi.")
        val receipt = text == "Подтвердить приёмку упаковки" || text == "Принята · Android mix"
        var samples = 0
        var previous = ""
        var forward = true
        do {
            val nodes = activeNodes()
            if (receipt && samples < 8) {
                val summary = "window=${nodes.firstOrNull()?.windowId} selected=${nodes.any { it.matches("Выбрано · Android mix") }} " +
                    "confirm=${nodes.any { it.matches("Подтвердить приёмку упаковки") }} " +
                    "loading=${nodes.any { it.matches("Загрузка отправок…") }} " +
                    "pending=${nodes.count { it.matches("Ожидает приёмки") }} accepted=${nodes.count { it.matches("Принята · Android mix") }}"
                if (previous != summary) {
                    android.util.Log.i("MFQueueWindow", "search=$text $summary")
                    previous = summary
                    samples++
                }
            }
            val found = if (unique) nodes.count(condition) == 1 else nodes.any(condition)
            if (found) return
            last.clear()
            markers.filterTo(last) { label -> nodes.any { it.matches(label) } }
            observed.addAll(last)
            if (nodes.none { it.matches(text) }) {
                val direction = if (forward) AccessibilityAction.ACTION_SCROLL_FORWARD
                    else AccessibilityAction.ACTION_SCROLL_BACKWARD
                if (scroll(nodes, direction)) continue
                forward = !forward
            }
            SystemClock.sleep(100)
        } while (SystemClock.uptimeMillis() < deadline)
        throw AssertionError("Элемент недоступен: $text. Видны при поиске: $observed. Последний снимок: $last")
    }

    private fun scroll(nodes: List<AccessibilityNodeInfo>, direction: AccessibilityAction): Boolean {
        val scroller = nodes.lastOrNull { it.isScrollable && direction in it.actionList } ?: return false
        if (!scroller.performAction(direction.id)) return false
        // Allow the accessibility tree to follow the system scroll animation.
        SystemClock.sleep(250)
        return true
    }

    private fun activeNodes(): List<AccessibilityNodeInfo> {
        if (Build.VERSION.SDK_INT >= 33) automation.clearCache()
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
