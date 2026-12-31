package ru.productionmf.v2

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.OutlinedTextField
import androidx.compose.ui.Modifier
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import androidx.compose.material3.AlertDialog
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
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.UUID
import javax.net.ssl.SSLException

internal data class IncomingTransfer(
    val id: String, val eventId: String, val operationId: String, val workshopId: String,
    val workshopCode: String, val orderNumber: String, val packageCode: String, val lotNumber: String,
    val item: String, val amount: String, val receivedLocation: String?,
    val receiver: String, val divisible: Boolean, val balance: String?, val target: DamageTarget?,
    val availability: String?,
)
internal data class DamageTarget(
    val position: String, val location: String, val receipt: String, val revision: String, val physical: String, val isolated: String,
    val pending: String? = null,
)
internal data class ReceiptLocation(val id: String, val workshopId: String, val code: String)
internal data class OverdueReceipts(val workshopCode: String, val count: Int)
internal data class TransferReceiptQueue(
    val transfers: List<IncomingTransfer>, val locations: List<ReceiptLocation>,
    val overdueReceipts: List<OverdueReceipts>?,
)
internal data class ReceiptAmounts(val quantity: String, val damage: String, val description: String) {
    fun valid(limit: String): Boolean {
        fun decimal(value: String) = value.length <= 36 && value.matches(Regex("""(0|[1-9][0-9]*)(\.[0-9]+)?"""))
        if (!decimal(quantity) || !decimal(damage)) return false
        val received = quantity.toBigDecimal()
        val damaged = damage.toBigDecimal()
        return received.signum() > 0 && received <= limit.toBigDecimal() && damaged <= received &&
            if (damaged.signum() == 0) description.isEmpty() else description.isNotBlank() && description.length <= 400
    }
}
internal data class TransferReceiptCommand(
    val transfer: IncomingTransfer, val location: ReceiptLocation, val key: String, val amounts: ReceiptAmounts? = null, val damageOnly: Boolean = false,
)

data class TransferStatus(val eventId: String, val state: String, val reason: String?)

internal fun transferStatuses(view: JSONObject): List<TransferStatus> {
    val rows = view.getJSONArray("receipts")
    return List(rows.length()) { index ->
        val row = rows.getJSONObject(index)
        val id = row.getString("eventId")
        val state = row.getString("processingStatus")
        val reason = row.optString("reasonCode").takeIf { it.isNotBlank() }
        require(validUuid(id) && row.get("deliveryStatus") == "received")
        require(when (state) {
            "waiting_dependency" -> row.whole("revision") == 2L && reason == "dependency_missing"
            "applied" -> row.whole("revision") >= 3 && reason == null
            "conflict", "rejected" -> row.whole("revision") >= 3 && reason != null
            else -> false
        })
        TransferStatus(id, state, reason)
    }
}

@Composable
internal fun ReceiptIndicator(statuses: List<TransferStatus>, stale: Boolean, details: Boolean) {
    if (statuses.isEmpty()) return
    val waiting = statuses.count { it.state == "waiting_dependency" }
    val applied = statuses.count { it.state == "applied" }
    Text("Приёмки · ожидают: $waiting · применены: $applied · проблемы: ${statuses.size - waiting - applied}")
    if (stale) Text("Последнее подтверждение сервера. Данные могут быть устаревшими.")
    if (details) statuses.forEach { status ->
        val label = when (status.state) {
            "waiting_dependency" -> "Ожидает отправки"
            "applied" -> "Применена"
            else -> "Не применена · ${status.reason}"
        }
        Text("${status.eventId} · $label")
    }
}

private const val transferPath = "/inventory/warehouse-transfers"

private fun damageOwner(settings: ServerSettings, receiver: String, receipt: String) =
    "${settings.scope}:${settings.deviceId}:$receiver:$receipt"

internal suspend fun loadTransferReceipts(
    wifi: WifiApi, settings: ServerSettings, token: String, vault: Vault? = null,
): TransferReceiptQueue {
    wifi.confirm(settings)
    val result = wifi.request(settings.origin, transferPath, token = token)
    fun <T> JSONArray.rows(read: (JSONObject) -> T) = List(length()) { index -> read(getJSONObject(index)) }
    val transfers = result.getJSONArray("transfers").rows { row ->
        IncomingTransfer(
            row.getString("transferId"), row.getString("dispatchEventId"), row.getString("operationId"),
            row.getString("workshopId"), row.getString("workshopCode"), row.getString("orderNumber"),
            row.getString("packageCode"), row.getString("lotNumber"), row.getString("itemName"),
            row.getString("quantity") + " " + row.getString("unit"),
            if (row.isNull("receivedLocation")) null else row.getString("receivedLocation"),
            result.optString("receiverId"), row.optBoolean("divisible"),
            if (row.isNull("receivedQuantity") || (row.getString("unresolvedQuantity").toBigDecimal().signum() == 0 &&
                row.getString("damagedQuantity").toBigDecimal().signum() == 0)) null
            else "Принято ${row.getString("receivedQuantity")} · расхождение ${row.getString("unresolvedQuantity")} · " +
                "изолировано при приёмке ${row.getString("damagedQuantity")} ${row.getString("unit")}",
            if (row.isNull("positionId")) null else DamageTarget(row.getString("positionId"),
                row.getString("locationId"), row.getString("receiptId"), row.getString("damageRevision"),
                row.getString("physicalQuantity"), row.getString("isolatedQuantity")),
            if (row.isNull("availableQuantity")) null else
                "Резерв ${row.getString("reservedQuantity")} · доступно ${row.getString("availableQuantity")} ${row.getString("unit")}",
        )
    }
    return TransferReceiptQueue(
        withContext(Dispatchers.IO) {
            transfers.map { transfer ->
                val target = transfer.target ?: return@map transfer
                val owner = damageOwner(settings, transfer.receiver, target.receipt)
                transfer.copy(target = target.copy(pending = vault?.pendingDamage(owner)))
            }
        },
        result.getJSONArray("locations").rows { row ->
            ReceiptLocation(row.getString("locationId"), row.getString("workshopId"), row.getString("code"))
        },
        result.optJSONArray("overdueReceipts")?.rows { row ->
            OverdueReceipts(row.getString("workshopCode"), row.getInt("count"))
        },
    )
}

internal suspend fun sendTransferReceipt(
    wifi: WifiApi, settings: ServerSettings, token: String, command: TransferReceiptCommand, vault: Vault? = null,
): String {
    wifi.confirm(settings)
    val transfer = command.transfer
    if (command.damageOnly) {
        val target = checkNotNull(transfer.target)
        val amounts = checkNotNull(command.amounts)
        val fields = listOf("quality_hold_recorded", command.key, transfer.receiver, settings.deviceId,
            target.position, target.location, target.receipt, amounts.damage, amounts.description, target.revision)
        val signature = withContext(Dispatchers.IO) {
            DeviceIdentity.signBytes(settings.deviceId, fields.joinToString("\u0000").toByteArray())
        }
        val report = JSONObject().put("positionId", target.position).put("locationId", target.location)
            .put("sourceId", target.receipt).put("damageRevision", target.revision).put("quantity", amounts.damage)
            .put("reason", amounts.description).put("deviceSignature", signature)
        val owner = damageOwner(settings, transfer.receiver, target.receipt)
        val data = JSONArray(listOf(command.key, target.revision, amounts.damage, amounts.description)).toString()
        val store = checkNotNull(vault)
        withContext(Dispatchers.IO) { store.rememberDamage(owner, data) }
        try {
            val ack = wifi.request(settings.origin, "/inventory/received-damage", "POST", report, token = token,
                idempotencyKey = command.key)
            require(ack.getString("eventId") == command.key && ack.getString("processingStatus") == "applied")
        } catch (rejection: ApiRejected) {
            if (rejection.status == 409 || rejection.status == 400) {
                withContext(Dispatchers.IO) { store.finishDamage(owner, data) }
            }
            throw rejection
        }
        withContext(Dispatchers.IO) { store.finishDamage(owner, data) }
        return "applied"
    }
    val body = JSONObject().put("operationId", transfer.operationId)
        .put("dispatchEventId", transfer.eventId).put("locationId", command.location.id)
    command.amounts?.let { amounts ->
        val fields = listOf("warehouse_transfer_receipt", command.key, transfer.receiver, settings.deviceId,
            transfer.eventId, transfer.id, transfer.operationId, command.location.id,
            amounts.quantity, amounts.damage, amounts.description)
        val signature = withContext(Dispatchers.IO) {
            DeviceIdentity.signBytes(settings.deviceId, fields.joinToString("\u0000").toByteArray())
        }
        body.put("quantity", amounts.quantity).put("damagedQuantity", amounts.damage).put("deviceSignature", signature)
        if (amounts.description.isNotEmpty()) body.put("damageDescription", amounts.description)
    }
    return wifi.request(settings.origin, "$transferPath/${transfer.id}/receipts", "POST", body, token = token,
        idempotencyKey = command.key).getString("processingStatus")
}

@Composable
internal fun TransferReceiptScreen(
    statuses: List<TransferStatus>,
    networkChanges: StateFlow<Long>,
    read: suspend () -> TransferReceiptQueue,
    send: suspend (TransferReceiptCommand) -> String,
) {
    var visible by remember { mutableStateOf(false) }
    LifecycleResumeEffect(Unit) {
        visible = true
        onPauseOrDispose { visible = false }
    }
    val network by networkChanges.collectAsStateWithLifecycle()
    var reload by remember { mutableStateOf(0) }
    var queue by remember(network, visible) { mutableStateOf<TransferReceiptQueue?>(null) }
    var error by remember(network, visible) { mutableStateOf("") }
    var notice by remember(network, visible) { mutableStateOf("") }
    var selected by remember(network, visible) { mutableStateOf<IncomingTransfer?>(null) }
    var amounts by remember(selected) { mutableStateOf<ReceiptAmounts?>(null) }
    var location by remember(selected) { mutableStateOf<ReceiptLocation?>(null) }
    var command by remember(network, visible) { mutableStateOf<TransferReceiptCommand?>(null) }
    val keys = remember { mutableMapOf<Triple<String, String, ReceiptAmounts?>, String>() }

    LaunchedEffect(network, visible, reload, statuses) {
        if (!visible) return@LaunchedEffect
        queue = null
        if (statuses.any { it.eventId in keys.values }) notice = ""
        do {
            try {
                val loaded = read()
                currentCoroutineContext().ensureActive()
                val editing = selected
                if (editing?.target != null && editing !in loaded.transfers) selected = null
                queue = loaded
                keys.keys.removeAll { (id, _) -> loaded.transfers.none { it.id == id && it.receivedLocation == null } }
                if (loaded.overdueReceipts == null) return@LaunchedEffect
            } catch (errorResult: CancellationException) {
                throw errorResult
            } catch (errorResult: Exception) {
                queue = null
                if (selected?.target != null) selected = null
                error = transferError(errorResult)
                return@LaunchedEffect
            }
            delay(15_000)
        } while (true)
    }
    LaunchedEffect(command) {
        val pending = command ?: return@LaunchedEffect
        error = ""
        notice = ""
        try {
            val status = send(pending)
            currentCoroutineContext().ensureActive()
            notice = if (pending.damageOnly) "Повреждение зарегистрировано." else if (status == "applied") "Приёмка подтверждена." else "Подтверждение ожидает записи отправки."
        } catch (errorResult: CancellationException) {
            throw errorResult
        } catch (errorResult: Exception) {
            error = transferError(errorResult)
        }
        currentCoroutineContext().ensureActive()
        command = null
        selected = null
        reload += 1
    }

    Text("Приёмка упаковок", style = MaterialTheme.typography.titleLarge)
    OutlinedButton(enabled = command == null, onClick = { error = ""; notice = ""; reload += 1 }) { Text("Обновить отправки") }
    if (error.isNotBlank()) Text(error, color = MaterialTheme.colorScheme.error)
    if (notice.isNotBlank()) Text(notice)
    if (visible && queue == null && error.isBlank()) Text("Загрузка отправок…")
    val snapshot = queue
    if (visible && snapshot != null) {
        snapshot.overdueReceipts.orEmpty().forEach { warning ->
            Text("Участок ${warning.workshopCode} · превышен срок ожидания отправки: ${warning.count}. " +
                "Приёмки не применены.", color = MaterialTheme.colorScheme.error)
        }
        if (snapshot.transfers.isEmpty()) Text("Нет отправок на ваши участки.")
        snapshot.transfers.forEach { transfer ->
            HorizontalDivider()
            Text("${transfer.packageCode} · ${transfer.item}", style = MaterialTheme.typography.titleMedium)
            Text("ПЗ ${transfer.orderNumber} · ${transfer.workshopCode} · партия ${transfer.lotNumber} · ${transfer.amount}")
            transfer.balance?.let { Text(it) }
            if (transfer.receivedLocation != null) {
                Text("Принята · ${transfer.receivedLocation}")
                transfer.target?.let { target ->
                    Text("Физически ${target.physical} · сейчас изолировано ${target.isolated}")
                    transfer.availability?.let { Text(it) }
                    if (target.pending != null) {
                        val saved = JSONArray(target.pending)
                        Text("Нет подтверждения · ${saved.getString(2)} · ${saved.getString(3)} · ${saved.getString(0)}")
                        OutlinedButton(enabled = command == null, onClick = {
                            val original = transfer.copy(target = target.copy(revision = saved.getString(1)))
                            val place = ReceiptLocation(target.location, transfer.workshopId, transfer.receivedLocation)
                            val values = ReceiptAmounts(target.physical, saved.getString(2), saved.getString(3))
                            command = TransferReceiptCommand(original, place, saved.getString(0), values, damageOnly = true)
                        }) { Text("Повторить с тем же ID · ${transfer.packageCode}") }
                    } else if (target.physical.toBigDecimal().signum() > 0) {
                        OutlinedButton(enabled = command == null, onClick = { selected = transfer }) {
                            Text("Повреждение · ${transfer.packageCode}")
                        }
                    }
                }
            }
            else {
                Text("Ожидает приёмки")
                if (snapshot.locations.none { it.workshopId == transfer.workshopId }) Text("На участке нет настроенного места хранения.")
                else OutlinedButton(enabled = command == null, onClick = { selected = transfer }) { Text("Принять · ${transfer.packageCode}") }
            }
        }
    }
    // A status refresh temporarily removes the list. Keep the editor mounted until the target is checked.
    if (visible) {
        selected?.let { transfer ->
            val target = transfer.target
            if (target != null) {
                val edit = amounts ?: ReceiptAmounts(target.physical, if (transfer.divisible) "" else target.physical, "")
                AlertDialog(
                    onDismissRequest = { if (command == null) selected = null },
                    title = { Text("Изоляция · ${transfer.packageCode} · ${transfer.receivedLocation}") },
                    text = {
                        Column(Modifier.verticalScroll(rememberScrollState())) {
                            OutlinedTextField(edit.damage, { amounts = (amounts ?: edit).copy(damage = it) },
                                enabled = command == null && transfer.divisible, label = { Text("Повреждено дополнительно") })
                            OutlinedTextField(edit.description, { amounts = (amounts ?: edit).copy(description = it) },
                                enabled = command == null, label = { Text("Описание повреждения") })
                        }
                    },
                    confirmButton = {
                        OutlinedButton(enabled = snapshot != null && command == null && edit.valid(target.physical) && edit.description.isNotBlank(),
                            onClick = {
                                if (selected != transfer || amounts != edit || command != null || queue == null) return@OutlinedButton
                                val place = ReceiptLocation(target.location, transfer.workshopId, checkNotNull(transfer.receivedLocation))
                                command = TransferReceiptCommand(transfer, place, UUID.randomUUID().toString(), edit, damageOnly = true)
                            }) { Text("Изолировать") }
                    },
                    dismissButton = { OutlinedButton(enabled = command == null, onClick = { selected = null }) { Text("Отмена") } },
                )
                return@let
            }
            if (snapshot == null) return@let
            val total = transfer.amount.substringBefore(' ')
            AlertDialog(
                onDismissRequest = { if (command == null) selected = null },
                title = { Text("Место фактической приёмки") },
                text = {
                    Column(Modifier.verticalScroll(rememberScrollState())) {
                        snapshot.locations.filter { it.workshopId == transfer.workshopId }.forEach { place ->
                            OutlinedButton(enabled = command == null, onClick = { location = place }) {
                                Text(if (location == place) "Выбрано · ${place.code}" else place.code)
                            }
                        }
                        if (transfer.divisible) {
                            val edit = amounts
                            if (edit == null) OutlinedButton(enabled = command == null, onClick = { amounts = ReceiptAmounts(total, "0", "") }) {
                                Text("Недостача или повреждение")
                            } else {
                                Text("Отправлено ${transfer.amount}. Повреждённое входит в принятое.")
                                OutlinedTextField(edit.quantity, { amounts = amounts?.copy(quantity = it) },
                                    enabled = command == null, label = { Text("Фактически принято") })
                                OutlinedTextField(edit.damage, { amounts = amounts?.copy(damage = it) },
                                    enabled = command == null, label = { Text("Из них повреждено") })
                                OutlinedTextField(edit.description, { amounts = amounts?.copy(description = it) },
                                    enabled = command == null, label = { Text("Описание повреждения") })
                                if (!edit.valid(total)) Text("Проверьте количества и описание повреждения.")
                            }
                        }
                    }
                },
                confirmButton = {
                    val checked = amounts
                    val place = location
                    val ready = place != null && command == null && checked?.valid(total) != false
                    OutlinedButton(enabled = ready, onClick = {
                        if (!ready || command != null || selected != transfer || location != place ||
                            place == null || checked != amounts || queue == null) return@OutlinedButton
                        val key = keys.getOrPut(Triple(transfer.id, place.id, checked)) { UUID.randomUUID().toString() }
                        command = TransferReceiptCommand(transfer, place, key, checked)
                    }) { Text("Подтвердить приёмку упаковки") }
                },
                dismissButton = { OutlinedButton(enabled = command == null, onClick = { selected = null }) { Text("Отмена") } },
            )
        }
    }
}

private fun transferError(error: Exception) = when (error) {
    is ApiRejected -> error.message.orEmpty()
    is ServerScopeChanged -> "Серверная среда изменилась. Проверьте подключение."
    is SSLException -> "Не удалось подтвердить подлинность HTTPS-сервера."
    is IOException -> "Проверьте подключение по Wi-Fi и обновите отправки."
    else -> "Не удалось прочитать данные приёмки."
}
