package ru.productionmf.v2

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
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
import org.json.JSONObject
import java.util.UUID
import java.io.IOException
import javax.net.ssl.SSLException

internal data class QueueWorkshop(val id: String, val code: String)
internal data class QueueOperation(
    val stage: String, val orderId: String, val assignedToMe: Boolean = false,
    val operationId: String = "", val priority: String? = null, val materialRequestVersion: String? = null,
    val versionWarning: String? = null, val blocked: Boolean = false,
)
internal data class QueueMove(val operationId: String, val rank: Int, val revision: String)
internal data class QueueCommand(val move: QueueMove, val reason: String, val key: String = UUID.randomUUID().toString())

internal suspend fun sendQueueCommand(wifi: WifiApi, settings: ServerSettings, token: String, command: QueueCommand) {
    wifi.confirm(settings)
    wifi.request(settings.origin, "/operations/${command.move.operationId}/queue", "PATCH",
        JSONObject().put("queueRank", command.move.rank).put("reason", command.reason),
        token = token, idempotencyKey = command.key, queueRevision = command.move.revision)
}
internal data class OperatorQueueSnapshot(
    val workshops: List<QueueWorkshop>,
    val selected: String?,
    val operations: List<QueueOperation>,
    val denied: Boolean = false,
    val revision: String? = null,
)

internal fun canReadWorkshopQueue(role: String?) = role == "operator" || role == "supervisor"

internal suspend fun readPersonalOperations(wifi: WifiApi, settings: ServerSettings, token: String, workshop: String) =
    wifi.readArray(settings.origin, "/operations/my-assignments?workshopId=$workshop", token).operationIds()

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
        readPersonalOperations(wifi, settings, token, workshop)
    } else emptySet()
    val (rows, queueRevision) = wifi.readQueue(settings.origin, workshop, token)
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
        val id = row.getString("operationId")
        QueueOperation(row.getString("stage"), row.getString("orderId"), id in assignedIds, id,
            if (role == "supervisor") row.optString("priority").takeIf { it in priorityLabels } else null,
            if (role == "supervisor" && row.optBoolean("materialRequestApplicable")) {
                row.optString("versionId").takeIf { it.isNotBlank() }
            } else null,
            row.optJSONObject("versionError")?.let {
                when {
                    !it.getBoolean("started") -> "Ошибка версии ПЗ."
                    else -> MixWarning(row.getString("orderId"), it.getString("severity") == "critical", it.getBoolean("permitted")).message
                }
            }, row.optJSONObject("versionError")?.let { !it.getBoolean("permitted") } == true)
    }, revision = queueRevision.takeIf { role == "supervisor" })
}

private val priorityLabels = mapOf("high" to "Высокий", "normal" to "Обычный", "low" to "Низкий")

@Composable
internal fun WorkshopQueueScreen(
    profile: Profile?, networkChanges: StateFlow<Long>, reorder: (suspend (QueueCommand) -> Unit)? = null,
    requestMaterials: (suspend (MaterialRequestTarget, String?) -> MaterialRequestReceipt?)? = null,
    start: (suspend (String, StartAction, LiveStart?) -> StartView)? = null,
    measure: (suspend (String, MeasurementInput?) -> MeasurementView)? = null,
    consume: (suspend (String, ConsumptionAction) -> ConsumptionView)? = null,
    remaining: (suspend (String, RemainingAction) -> RemainingView)? = null,
    submit: (suspend (String, SubmissionView?) -> SubmissionView)? = null,
    readings: (suspend (String, JournalSection) -> JSONObject)? = null,
    prepare: (suspend (String, PreparationAction) -> PreparationView)? = null,
    closeMix: (suspend (String, CloseCommand?) -> CloseState)? = null,
    pollMillis: Long = 15_000,
    acknowledge: (suspend (QueueOperation?, AckConfirmation?) -> AckView)? = null,
    selection: MutableState<String?> = remember { mutableStateOf<String?>(null) },
    read: suspend (String?) -> OperatorQueueSnapshot,
) {
    var selected by selection
    if (profile == null) {
        Text("Подтвердите полномочия по Wi-Fi")
        return
    }
    var resumed by remember { mutableStateOf(false) }
    LifecycleResumeEffect(Unit) {
        resumed = true
        onPauseOrDispose { resumed = false }
    }
    val visible = resumed
    val observedNetwork by networkChanges.collectAsStateWithLifecycle()
    val network = observedNetwork
    val viewer = profile.name to profile.role
    var attempt by remember { mutableStateOf(0) }
    var workshops by remember(viewer) { mutableStateOf(emptyList<QueueWorkshop>()) }
    var result by remember(viewer, network, visible, attempt) { mutableStateOf<OperatorQueueSnapshot?>(null) }
    var error by remember(viewer, network, visible, attempt) { mutableStateOf<String?>(null) }

    val workshopContext = selected ?: workshops.firstOrNull()?.id
    var proposal by remember(viewer, visible, workshopContext) { mutableStateOf<QueueMove?>(null) }
    var reason by remember(viewer, visible, workshopContext) { mutableStateOf("") }
    var pending by remember(viewer, visible, workshopContext) { mutableStateOf<QueueCommand?>(null) }
    var unresolved by remember(viewer, workshopContext) { mutableStateOf<QueueCommand?>(null) }
    var materialTarget by remember(viewer, workshopContext) { mutableStateOf<MaterialRequestTarget?>(null) }
    var materialRetry by remember(viewer, workshopContext) { mutableStateOf<Pair<MaterialRequestTarget, String>?>(null) }
    var notice by remember(viewer, visible, workshopContext) { mutableStateOf("") }

    LaunchedEffect(viewer, visible, workshopContext, pending) {
        val command = pending ?: return@LaunchedEffect
        if (!visible || profile.role != "supervisor" || reorder == null || unresolved !== command) return@LaunchedEffect
        if (networkChanges.value != network) {
            pending = null
            return@LaunchedEffect
        }
        notice = ""
        var keepCommand = false
        val message = try {
            reorder(command)
            "Порядок подтверждён сервером."
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (rejected: ApiRejected) {
            if (rejected.status == 409) "Очередь изменилась. Показан актуальный порядок." else rejected.message.orEmpty()
        } catch (_: ServerScopeChanged) {
            "Серверная среда изменилась. Проверьте подключение."
        } catch (_: SSLException) {
            keepCommand = true
            "Не удалось подтвердить подлинность HTTPS-сервера."
        } catch (_: IOException) {
            keepCommand = true
            ""
        } catch (_: IllegalStateException) {
            "Не удалось подтвердить перестановку."
        }
        currentCoroutineContext().ensureActive()
        if (pending !== command || unresolved !== command) return@LaunchedEffect
        pending = null
        if (!keepCommand) unresolved = null
        notice = message
        attempt += 1
    }

    var refresh by remember { mutableStateOf(0) }
    // The default workshop comes from this read. Publishing it must not restart the load.
    LaunchedEffect(viewer, network, visible, attempt, profile.assignmentIds, profile.mixErrors) {
        if (!visible) return@LaunchedEffect
        // Withdraw stale controls immediately, keeping forms for unaffected operations.
        // Only a new online queue read can add a personal mark.
        val ids = profile.assignmentIds
        result = result?.let { previous ->
            previous.copy(operations = previous.operations.map {
                if (it.assignedToMe && ids?.contains(it.operationId) != true) it.copy(assignedToMe = false) else it
            })
        }
        while (true) {
            // Polling an unchanged queue must not dispose an open start form.
            try {
                val snapshot = read(selected)
                currentCoroutineContext().ensureActive()
                if (networkChanges.value != network) return@LaunchedEffect
                val previousWorkshop = selected ?: workshops.firstOrNull()?.id
                if (snapshot.denied || (previousWorkshop != null && snapshot.selected != previousWorkshop)) {
                    materialTarget = null
                    materialRetry = null
                    unresolved = null
                    pending = null
                    proposal = null
                    notice = ""
                }
                fun includes(target: MaterialRequestTarget) = snapshot.operations.any {
                    it.operationId == target.operationId && it.materialRequestVersion == target.versionId
                }
                if (materialTarget?.let { !includes(it) } == true) materialTarget = null
                if (materialRetry?.first?.let { !includes(it) } == true) materialRetry = null
                if (selected == null) selected = snapshot.selected
                workshops = snapshot.workshops
                error = null
                result = snapshot
                refresh++
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (rejected: ApiRejected) {
                currentCoroutineContext().ensureActive()
                if (networkChanges.value != network) return@LaunchedEffect
                if (rejected.status in listOf(401, 403, 404)) {
                    materialTarget = null
                    materialRetry = null
                    unresolved = null
                    pending = null
                    proposal = null
                    notice = ""
                    workshops = emptyList()
                    error = "Очередь участка недоступна. Проверьте права или войдите заново."
                } else error = "Не удалось загрузить очередь участка."
            } catch (_: ServerScopeChanged) {
                currentCoroutineContext().ensureActive()
                if (networkChanges.value != network) return@LaunchedEffect
                materialTarget = null
                materialRetry = null
                unresolved = null
                pending = null
                proposal = null
                notice = ""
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
            if (error != null) result = null
            delay(pollMillis)
        }
    }

    Text("Очередь участка", style = MaterialTheme.typography.titleLarge)
    Text("Выданные операции. Выдача не разрешает запуск.")
    workshops.forEach { workshop ->
        OutlinedButton(onClick = {
            if (workshop.id != workshopContext) {
                materialTarget = null
                materialRetry = null
                unresolved = null
                pending = null
                proposal = null
                notice = ""
            }
            selected = workshop.id
            attempt++
        }) {
            Text(if (workshop.id == workshopContext) "Выбран участок · ${workshop.code}" else workshop.code)
        }
    }
    OutlinedButton(onClick = { attempt += 1 }) { Text("Обновить очередь") }
    if (visible && profile.role == "operator" && acknowledge != null) key(viewer, network) {
        VersionAckControls(null, acknowledge)
    }
    if (notice.isNotEmpty()) Text(notice)
    val snapshot = result
    val canSubmit = visible && pending == null && error == null && snapshot?.denied == false &&
        snapshot.selected == workshopContext && snapshot.revision != null
    var closing by remember(viewer, workshopContext, network, visible) { mutableStateOf<CloseCommand?>(null) }
    var closure by remember(viewer, workshopContext, network, visible) { mutableStateOf<CloseState?>(null) }
    if (closeMix != null && profile.role == "supervisor" && workshopContext != null && visible) {
        LaunchedEffect(closing, workshopContext, network) {
            val command = closing
            if (command == null && closure != null) return@LaunchedEffect
            try {
                closure = closeMix(workshopContext, command)
                if (command != null) attempt++
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                closure = CloseState(command, "Нет квитанции. Проверьте Wi-Fi и сеанс.")
            } finally {
                closing = null
            }
        }
        if (canSubmit) {
            closure?.message?.takeIf { it.isNotEmpty() }?.let { Text(it) }
            closure?.pending?.let { original ->
                Text("Закрытие без квитанции · ${original.operation} · ${original.key}")
                OutlinedButton(enabled = closing == null, onClick = { closing = original }) {
                    Text("Повторить исходное закрытие")
                }
            }
        }
    }
    if (canSubmit) {
        unresolved?.let { command ->
            Text("Квитанция не получена. Можно повторить тот же запрос.")
            OutlinedButton(onClick = { if (networkChanges.value == network) pending = command }) {
                Text("Повторить перестановку")
            }
        }
    }
    materialTarget?.let { target ->
        val currentOperation = snapshot?.operations?.any {
            it.operationId == target.operationId && it.materialRequestVersion == target.versionId
        } == true
        if (requestMaterials != null) {
            MaterialRequestDialog(target, networkChanges, network, visible && currentOperation, requestMaterials,
                unresolvedKey = { materialRetry?.takeIf { it.first == target }?.second },
                updateKey = { key ->
                    if (materialTarget == target) materialRetry = key?.let { target to it }
                },
                close = { materialTarget = null },
            )
        }
    }
    proposal?.let { move ->
        AlertDialog(onDismissRequest = { proposal = null }, title = { Text("Перестановка операции") },
            text = { OutlinedTextField(value = reason, onValueChange = { if (it.length <= 500) reason = it },
                label = { Text("Причина перестановки") }) },
            confirmButton = {
                OutlinedButton(enabled = reason.isNotBlank() && canSubmit, onClick = {
                    if (networkChanges.value == network && unresolved == null) {
                        val command = QueueCommand(move, reason.trim())
                        unresolved = command
                        pending = command
                        proposal = null
                    }
                }) { Text("Подтвердить перестановку") }
            },
            dismissButton = { OutlinedButton(onClick = { proposal = null }) { Text("Отмена") } })
    }
    when {
        !visible -> Unit
        error != null -> Text(checkNotNull(error), color = MaterialTheme.colorScheme.error)
        snapshot == null -> Text("Загрузка очереди…")
        snapshot.denied -> Text("Участок больше не закреплён за вами.", color = MaterialTheme.colorScheme.error)
        snapshot.workshops.isEmpty() -> Text("Участки не закреплены.")
        snapshot.operations.isEmpty() -> Text("На этот участок пока ничего не выдано.")
        else -> snapshot.operations.forEachIndexed { rank, operation ->
            val warning = profile.mixErrors[operation.operationId]
            val blocked = operation.blocked || warning?.permitted == false
            val message = if (operation.blocked && warning?.critical != true) operation.versionWarning
                else warning?.message ?: operation.versionWarning
            HorizontalDivider()
            Column {
                Text(operation.stage, style = MaterialTheme.typography.titleMedium)
                Text("ПЗ ${operation.orderId}")
                Text("Выдано")
                message?.let { Text("$it Новые циклы запрещены.", color = MaterialTheme.colorScheme.error) }
                operation.priority?.let { Text("Приоритет ПЗ: ${priorityLabels[it]}") }
                val revision = snapshot.revision
                if (profile.role == "supervisor" && reorder != null && revision != null && operation.priority != null) {
                    for ((target, label) in listOf(rank - 1 to "Выше", rank + 1 to "Ниже")) {
                        if (snapshot.operations.getOrNull(target)?.priority == operation.priority) {
                            OutlinedButton(enabled = unresolved == null, onClick = {
                                reason = ""
                                proposal = QueueMove(operation.operationId, target, revision)
                            }) { Text("$label · ${operation.stage}") }
                        }
                    }
                }
                val materialVersion = operation.materialRequestVersion
                if (requestMaterials != null && materialVersion != null && workshopContext != null) {
                    val target = MaterialRequestTarget(operation.orderId, materialVersion, operation.operationId, workshopContext)
                    OutlinedButton(enabled = materialRetry?.first?.let { it == target } ?: true, onClick = {
                        if (networkChanges.value == network) materialTarget = target
                    }) { Text("Запрос материалов · ${operation.stage}") }
                }
                if (profile.role == "supervisor" && readings != null && materialVersion != null && workshopContext != null) {
                    key(viewer, workshopContext, operation.operationId, materialVersion, network) {
                        SupervisorMeasurements(operation.operationId, materialVersion, operation.stage,
                            close = { journal, dismiss ->
                                if (!blocked && canSubmit && closeMix != null && closure != null && closure?.pending == null && closing == null) {
                                    CloseForm(journal, { readings(it, JournalSection.Close) }) {
                                        closing = it
                                        dismiss()
                                    }
                                }
                            },
                            readPreparations = { readings(it, JournalSection.Preparations) },
                            read = { readings(it, JournalSection.Measurements) })
                    }
                }
                if (operation.assignedToMe) {
                    Text("Назначено вам")
                    if (start != null) key(operation.operationId, network) {
                        if (!blocked) {
                            CriticalStartControls(operation.operationId, operation.stage, start)
                            if (measure != null) MeasurementControls(operation.operationId, operation.stage, measure)
                            if (prepare != null) key(viewer, workshopContext, materialVersion) {
                                PreparationControls(operation.operationId, operation.stage, prepare)
                            }
                            if (consume != null) ConsumptionControls(operation.operationId, operation.stage, consume)
                            if (remaining != null) RemainingControls(operation.operationId, operation.stage, refresh, remaining)
                        }
                        if (submit != null) SubmissionControls(operation.operationId, operation.stage, blocked, submit)
                        if (acknowledge != null && profile.role == "operator") key(viewer, workshopContext, operation.orderId) {
                            VersionAckControls(operation, acknowledge)
                        }
                    }
                }
            }
        }
    }
}
