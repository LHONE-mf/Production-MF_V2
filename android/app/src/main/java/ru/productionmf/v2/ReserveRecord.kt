package ru.productionmf.v2

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.room.withTransaction
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.util.UUID

internal data class ReserveBasis(
    val author: String, val revision: Long, val epoch: Long, val operation: String, val stage: String,
    val version: String, val start: String, val draw: String, val physical: String, val pack: ReservedPackage,
)

internal suspend fun reserveBases(api: WifiApi, settings: ServerSettings, token: String, permit: OfflinePermit): List<ReserveBasis> {
    api.confirm(settings)
    val inbox = api.request(settings.origin, "/sync/reconciliations", token = token)
    check(inbox.getString("authorId") == permit.author)
    return inbox.getJSONArray("records").objects().map {
        ReserveBasis(permit.author, permit.scopeRevision, permit.approvalEpoch, it.getString("operationId"),
            it.getString("stage"), it.getString("versionId"), it.getString("startAuthorizationId"),
            it.getString("draw"), it.getString("physicalQuantity"), ReservedPackage.read(it))
    }
}

internal data class ReserveInput(val basis: ReserveBasis, val remaining: String, val amount: String?, val reason: String) {
    fun valid(): Boolean {
        if (!remaining.validObservation() || !basis.pack.eligible) return false
        val balance = remaining.toBigDecimal()
        val stock = basis.physical.toBigDecimal()
        if (amount == null) return balance.compareTo(stock) != 0 && reason.validReason()
        return amount.validObservation() && amount.toBigDecimal().signum() > 0 &&
            amount.toBigDecimal() <= basis.pack.quantity.toBigDecimal() && (balance + amount.toBigDecimal()).compareTo(stock) == 0
    }

    fun original(permit: OfflinePermit, elapsed: Long): DraftOriginal {
        val pack = basis.pack
        require(valid() && basis.author == permit.author && basis.revision == permit.scopeRevision &&
            basis.epoch == permit.approvalEpoch && permit.allows(if (amount == null) "reserve.reconcile" else "material.consume"))
        val id = UUID.randomUUID().toString()
        val payload = JSONObject().put("reservationId", pack.reservation).put("unit", pack.unit)
        val event = JSONObject().put("envelopeVersion", 1).put("eventId", id).put("authorId", permit.author)
            .put("deviceId", permit.deviceId).put("versionId", basis.version).put("startAuthorizationId", basis.start)
            .put("occurredAt", Instant.ofEpochMilli(permit.issuedAt + elapsed).toString())
            .put("offlineProof", JSONObject().put("signedPermit", permit.signature).put("anchorId", permit.id)
                .put("elapsedMillis", elapsed).put("bootMarker", permit.anchor.boot))
            .put("dependencies", JSONArray().put(basis.draw)).put("files", JSONArray()).put("payload", payload)
        if (amount == null) {
            event.put("type", "reserve_reconciled")
            payload.put("stage", "measured").put("physicalQuantity", basis.physical).put("reservedRemaining", pack.quantity)
                .put("actualRemaining", remaining).put("reason", reason)
        } else {
            event.put("type", "material_consumed").put("physicalActionId", UUID.randomUUID().toString())
            payload.put("operationId", basis.operation).put("positionId", pack.position).put("lotId", pack.lot)
                .put("handlingUnitId", pack.handlingUnit).put("quantity", amount).put("remainingObserved", remaining)
                .put("expectedReservedRemaining", pack.quantity).put("lossObserved", "0")
        }
        val signature = DeviceIdentity.signBytes(permit.deviceId, canonicalOrderPlan(event).toByteArray())
        return DraftOriginal(id, event.put("deviceSignature", signature).toString().also { require(it.fitsSyncEnvelope()) })
    }
}

internal data class ReserveStatus(val draw: String, val label: String)

internal suspend fun DraftDao.reserveHistory(type: String) = reserveOriginals().mapNotNull {
    val event = JSONObject(it.original)
    if (event.getString("type") != type) return@mapNotNull null
    val payload = event.getJSONObject("payload")
    val receipt = checkNotNull(outbox(it.eventId))
    val state = when {
        receipt.delivery != "received" -> "Нет квитанции · ${receipt.reasonCode ?: "ожидает отправки"}"
        receipt.processing == "conflict" -> "Конфликт · расход не проведён"
        receipt.processing == "applied" -> "Документ принят"
        else -> "Проверьте статус"
    }
    val value = payload.optString("quantity", payload.optString("actualRemaining"))
    ReserveStatus(event.getJSONArray("dependencies").getString(0),
        "$state · $value ${payload.getString("unit")} · ${event.getString("occurredAt")} · ${it.eventId}")
}

internal suspend fun ProfileStore.captureReserve(input: ReserveInput, permit: OfflinePermit, clock: () -> PermitClock) =
    use { db -> db.withTransaction {
        val dao = db.drafts()
        check(employeeId == permit.author && dao.reserveHistory(checkNotNull(permit.reserveType)).none { it.draw == input.basis.draw })
        val confirmed = JSONObject(checkNotNull(db.profiles().get(employeeId)).confirmedJson)
        check(confirmed.getLong("scopeRevision") == permit.scopeRevision &&
            confirmed.getLong("approvalEpoch") == permit.approvalEpoch)
        val profile = profileView(confirmed)
        if (input.amount != null) {
            check(profile.assignmentIds?.contains(input.basis.operation) == true)
            check(profile.mixErrors[input.basis.operation]?.permitted != false)
        }
        val original = input.original(permit, checkNotNull(permit.time(clock())))
        dao.append(original)
        dao.queue(DraftOutbox(original.eventId, "queued", "pending"))
        original
    } }

@Composable
internal fun ReserveControls(operator: Boolean, load: suspend () -> List<ReserveBasis>,
    save: suspend (ReserveInput) -> Unit, history: suspend () -> List<ReserveStatus>, sync: () -> Unit) {
    val title = if (operator) "Отложенный расход" else "Сверка резерва"
    var open by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf("") }
    var bases by remember { mutableStateOf(listOf<ReserveBasis>()) }
    var records by remember { mutableStateOf(listOf<ReserveStatus>()) }
    var selected by remember { mutableStateOf<ReserveBasis?>(null) }
    val scope = rememberCoroutineScope()
    fun run(input: ReserveInput? = null) {
        if (busy) return
        busy = true
        message = ""
        scope.launch {
            try {
                if (input != null) {
                    save(input)
                    selected = null
                    message = "Оригинал сохранён на устройстве"
                } else {
                    bases = emptyList()
                    records = history()
                    bases = load()
                }
                records = history()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                message = "Проверьте очередь, допуск и Wi-Fi. Не повторяйте расход."
            } finally { busy = false }
        }
    }
    OutlinedButton(onClick = { open = true; run() }) { Text(title) }
    if (!open) return
    AlertDialog(onDismissRequest = { if (!busy) open = false }, title = { Text(title) }, text = {
        Column(Modifier.verticalScroll(rememberScrollState())) {
            if (message.isNotEmpty()) Text(message)
            if (operator) Text("Только уже выполненный расход без потерь в начатом замесе при задержке связи. Не запускает замес. До сверки мастера остаётся в очереди.")
            val row = selected
            if (row == null) {
                records.forEach { Text(it.label) }
                if (records.isNotEmpty()) OutlinedButton(enabled = !busy, onClick = { sync(); open = false }) {
                    Text("Синхронизировать очередь")
                }
                val options = bases.filter { b -> records.none { it.draw == b.draw } }
                if (!busy && options.isEmpty()) Text("Нет доступных оснований")
                options.forEach { b ->
                    OutlinedButton(enabled = !busy, onClick = { selected = b }) {
                        Text("${b.stage} · ${b.pack.code} · партия ${b.pack.lotNumber}")
                    }
                }
            } else {
                var amount by remember(row) { mutableStateOf("") }
                var actual by remember(row) { mutableStateOf("") }
                var reason by remember(row) { mutableStateOf("") }
                Text("${row.pack.code} · учёт ${row.physical} · резерв ${row.pack.quantity} ${row.pack.unit}")
                Text("Основание ${row.draw}")
                if (operator) OutlinedTextField(amount, { amount = it.replace(',', '.') }, enabled = !busy,
                    label = { Text("Израсходовано") })
                OutlinedTextField(actual, { actual = it.replace(',', '.') }, enabled = !busy, label = { Text("Фактический остаток") })
                if (!operator) OutlinedTextField(reason, { reason = it }, enabled = !busy, label = { Text("Проверки и причина") })
                val input = ReserveInput(row, actual, amount.takeIf { operator }, reason)
                OutlinedButton(enabled = !busy && input.valid(), onClick = { run(input) }) {
                    Text(if (operator) "Подписать расход в очередь" else "Подписать замер по Wi-Fi")
                }
            }
        }
    }, confirmButton = { OutlinedButton(enabled = !busy, onClick = { open = false; selected = null }) { Text("Закрыть") } })
}
