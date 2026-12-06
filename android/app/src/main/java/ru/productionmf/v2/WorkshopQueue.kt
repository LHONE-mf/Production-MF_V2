package ru.productionmf.v2

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.StateFlow
import org.json.JSONException
import java.io.IOException
import javax.net.ssl.SSLException

internal data class QueueWorkshop(val id: String, val code: String)
internal data class QueueOperation(val stage: String, val orderId: String, val assignedToMe: Boolean = false)
internal data class OperatorQueueSnapshot(
    val workshops: List<QueueWorkshop>,
    val selected: String?,
    val operations: List<QueueOperation>,
    val denied: Boolean = false,
)

internal fun canReadWorkshopQueue(role: String?) = role == "operator" || role == "supervisor"

internal suspend fun readWorkshopQueue(
    wifi: WifiApi, settings: ServerSettings, token: String, selected: String?, expectedRole: String,
): OperatorQueueSnapshot {
    val revision = wifi.networkChanges.value
    wifi.confirm(settings)
    val profile = wifi.request(settings.origin, "/me", token = token)
    val role = profile.getJSONObject("employee").getString("role")
    if (role != expectedRole || !canReadWorkshopQueue(role)) {
        throw ApiRejected(403, "permission_denied", "Очередь участка недоступна")
    }
    val assigned = profile.getJSONArray("workshops")
    val workshops = List(assigned.length()) { index ->
        val workshop = assigned.getJSONObject(index)
        QueueWorkshop(workshop.getString("workshopId"), workshop.getString("code"))
    }
    val workshop = selected ?: workshops.firstOrNull()?.id
    if (workshop == null) return OperatorQueueSnapshot(workshops, null, emptyList())
    if (workshops.none { it.id == workshop }) return OperatorQueueSnapshot(workshops, workshop, emptyList(), denied = true)
    val assignedIds = if (role == "operator") {
        val personal = wifi.readArray(settings.origin, "/operations/my-assignments?workshopId=$workshop", token)
        (0 until personal.length()).map(personal::getString).toSet()
    } else emptySet()
    val rows = wifi.readArray(settings.origin, "/operations?workshopId=$workshop", token)
    if (role == "supervisor") {
        val current = wifi.request(settings.origin, "/me", token = token)
        val scope = current.getJSONArray("workshops")
        if (current.getJSONObject("employee").getString("role") != role ||
            (0 until scope.length()).none { scope.getJSONObject(it).getString("workshopId") == workshop }
        ) throw ApiRejected(403, "permission_denied", "Очередь участка недоступна")
    }
    if (revision != wifi.networkChanges.value) throw WifiUnavailable()
    return OperatorQueueSnapshot(workshops, workshop, List(rows.length()) { index ->
        val row = rows.getJSONObject(index)
        QueueOperation(row.getString("stage"), row.getString("orderId"), row.getString("operationId") in assignedIds)
    })
}

@Composable
internal fun WorkshopQueueScreen(
    profile: Profile, networkChanges: StateFlow<Long>, read: suspend (String?) -> OperatorQueueSnapshot,
) {
    var visible by remember { mutableStateOf(false) }
    LifecycleResumeEffect(Unit) {
        visible = true
        onPauseOrDispose { visible = false }
    }
    val network by networkChanges.collectAsStateWithLifecycle()
    var selected by remember(profile) { mutableStateOf<String?>(null) }
    var attempt by remember { mutableStateOf(0) }
    var workshops by remember(profile, visible) { mutableStateOf(emptyList<QueueWorkshop>()) }
    var result by remember(profile, network, visible, selected, attempt) { mutableStateOf<OperatorQueueSnapshot?>(null) }
    var error by remember(profile, network, visible, selected, attempt) { mutableStateOf<String?>(null) }

    LaunchedEffect(profile, network, visible, selected, attempt) {
        if (!visible) return@LaunchedEffect
        while (true) {
            result = null
            error = null
            try {
                val snapshot = read(selected)
                currentCoroutineContext().ensureActive()
                workshops = snapshot.workshops
                result = snapshot
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (rejected: ApiRejected) {
                if (rejected.status in listOf(401, 403, 404)) {
                    workshops = emptyList()
                    error = "Очередь участка недоступна. Проверьте права или войдите заново."
                } else error = "Не удалось загрузить очередь участка."
            } catch (_: ServerScopeChanged) {
                workshops = emptyList()
                error = "Серверная среда изменилась. Проверьте подключение."
            } catch (_: SSLException) {
                error = "Не удалось подтвердить подлинность HTTPS-сервера."
            } catch (_: IOException) {
                error = "Очередь участка доступна при подключении к серверу по Wi-Fi."
            } catch (_: IllegalStateException) {
                error = "Не удалось загрузить очередь участка."
            } catch (_: JSONException) {
                error = "Не удалось прочитать список операций."
            }
            delay(15_000)
        }
    }

    Text("Очередь участка", style = MaterialTheme.typography.titleLarge)
    Text("Выданные операции. Выдача не разрешает запуск.")
    val active = selected ?: workshops.firstOrNull()?.id
    workshops.forEach { workshop ->
        OutlinedButton(onClick = { selected = workshop.id }) {
            Text(if (workshop.id == active) "Выбран участок · ${workshop.code}" else workshop.code)
        }
    }
    OutlinedButton(onClick = { attempt += 1 }) { Text("Обновить очередь") }
    val snapshot = result
    when {
        !visible -> Unit
        error != null -> Text(checkNotNull(error), color = MaterialTheme.colorScheme.error)
        snapshot == null -> Text("Загрузка очереди…")
        snapshot.denied -> Text("Участок больше не закреплён за вами.", color = MaterialTheme.colorScheme.error)
        snapshot.workshops.isEmpty() -> Text("Участки не закреплены.")
        snapshot.operations.isEmpty() -> Text("На этот участок пока ничего не выдано.")
        else -> snapshot.operations.forEach { operation ->
            HorizontalDivider()
            Column {
                Text(operation.stage, style = MaterialTheme.typography.titleMedium)
                Text("ПЗ ${operation.orderId}")
                Text("Выдано")
                if (operation.assignedToMe) Text("Назначено вам")
            }
        }
    }
}
