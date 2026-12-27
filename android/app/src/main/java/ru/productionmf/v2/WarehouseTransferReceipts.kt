package ru.productionmf.v2

import androidx.compose.foundation.layout.Column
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
)
internal data class ReceiptLocation(val id: String, val workshopId: String, val code: String)
internal data class OverdueReceipts(val workshopCode: String, val count: Int)
internal data class TransferReceiptQueue(
    val transfers: List<IncomingTransfer>, val locations: List<ReceiptLocation>,
    val overdueReceipts: List<OverdueReceipts>?,
)
internal data class TransferReceiptCommand(val transfer: IncomingTransfer, val location: ReceiptLocation, val key: String)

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

internal suspend fun loadTransferReceipts(wifi: WifiApi, settings: ServerSettings, token: String): TransferReceiptQueue {
    wifi.confirm(settings)
    val result = wifi.request(settings.origin, transferPath, token = token)
    fun <T> JSONArray.rows(read: (JSONObject) -> T) = List(length()) { index -> read(getJSONObject(index)) }
    return TransferReceiptQueue(
        result.getJSONArray("transfers").rows { row ->
            IncomingTransfer(
                row.getString("transferId"), row.getString("dispatchEventId"), row.getString("operationId"),
                row.getString("workshopId"), row.getString("workshopCode"), row.getString("orderNumber"),
                row.getString("packageCode"), row.getString("lotNumber"), row.getString("itemName"),
                row.getString("quantity") + " " + row.getString("unit"),
                if (row.isNull("receivedLocation")) null else row.getString("receivedLocation"),
            )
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
    wifi: WifiApi, settings: ServerSettings, token: String, command: TransferReceiptCommand,
): String {
    wifi.confirm(settings)
    val transfer = command.transfer
    val body = JSONObject().put("operationId", transfer.operationId)
        .put("dispatchEventId", transfer.eventId).put("locationId", command.location.id)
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
    var location by remember(selected) { mutableStateOf<ReceiptLocation?>(null) }
    var command by remember(network, visible) { mutableStateOf<TransferReceiptCommand?>(null) }
    val keys = remember { mutableMapOf<Pair<String, String>, String>() }

    LaunchedEffect(network, visible, reload, statuses) {
        if (!visible) return@LaunchedEffect
        queue = null
        if (statuses.any { it.eventId in keys.values }) notice = ""
        do {
            try {
                val loaded = read()
                currentCoroutineContext().ensureActive()
                queue = loaded
                keys.keys.removeAll { (id, _) -> loaded.transfers.none { it.id == id && it.receivedLocation == null } }
                if (loaded.overdueReceipts == null) return@LaunchedEffect
            } catch (errorResult: CancellationException) {
                throw errorResult
            } catch (errorResult: Exception) {
                queue = null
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
            notice = if (status == "applied") "Приёмка подтверждена." else "Подтверждение ожидает записи отправки."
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
            if (transfer.receivedLocation != null) Text("Принята · ${transfer.receivedLocation}")
            else {
                Text("Ожидает приёмки")
                if (snapshot.locations.none { it.workshopId == transfer.workshopId }) Text("На участке нет настроенного места хранения.")
                else OutlinedButton(enabled = command == null, onClick = { selected = transfer }) { Text("Принять · ${transfer.packageCode}") }
            }
        }
        selected?.let { transfer ->
            AlertDialog(
                onDismissRequest = { if (command == null) selected = null },
                title = { Text("Место фактической приёмки") },
                text = {
                    Column {
                        snapshot.locations.filter { it.workshopId == transfer.workshopId }.forEach { place ->
                            OutlinedButton(enabled = command == null, onClick = { location = place }) {
                                Text(if (location == place) "Выбрано · ${place.code}" else place.code)
                            }
                        }
                    }
                },
                confirmButton = {
                    OutlinedButton(enabled = location != null && command == null, onClick = {
                        val place = checkNotNull(location)
                        if (command == null) {
                            val key = keys.getOrPut(transfer.id to place.id) { UUID.randomUUID().toString() }
                            command = TransferReceiptCommand(transfer, place, key)
                        }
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
