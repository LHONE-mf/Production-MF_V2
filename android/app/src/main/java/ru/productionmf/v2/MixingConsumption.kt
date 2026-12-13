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
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.util.UUID

internal data class ReservedPackage(
    val reservation: String, val position: String, val lot: String, val handlingUnit: String,
    val code: String, val lotNumber: String, val quantity: String, val unit: String, val eligible: Boolean,
) {
    companion object {
        fun read(row: JSONObject) = ReservedPackage(row.getString("reservationId"), row.getString("positionId"),
            row.getString("lotId"), row.getString("handlingUnitId"), row.getString("packageCode"),
            row.getString("lotNumber"), row.getString("reservedRemaining"), row.getString("unit"), row.getBoolean("eligible"))
    }
}

internal data class ConsumptionInput(val version: String, val source: ReservedPackage, val remaining: String) {
    fun observation() = JSONObject().put("versionId", version).put("reservationId", source.reservation)
        .put("unit", source.unit).put("quantity", source.quantity).put("remainingObserved", remaining)
        .put("lossObserved", "0")
}

internal sealed interface ConsumptionAction {
    data object Open : ConsumptionAction
    data class Preview(val input: ConsumptionInput) : ConsumptionAction
    data class Confirm(val input: ConsumptionInput) : ConsumptionAction
    data class Retry(val key: String) : ConsumptionAction
}

internal sealed interface ConsumptionView {
    data class Choose(val version: String, val sources: List<ReservedPackage>) : ConsumptionView
    data class Preview(val input: ConsumptionInput, val calculated: String, val difference: String) : ConsumptionView
    data class Pending(val key: String, val summary: String) : ConsumptionView
    data class Posted(val summary: String, val movement: String) : ConsumptionView
}

internal suspend fun mixingConsumption(
    wifi: WifiApi, vault: Vault, settings: ServerSettings, session: String, author: String,
    operation: String, action: ConsumptionAction,
): ConsumptionView {
    val address = "consumption:$operation"
    val saved = vault.criticalStart(settings, author, address) ?: JSONObject()
    fun store() = vault.saveCriticalStart(settings, session, author, address, saved)
    val path = "/operations/$operation/mixing-inputs"
    wifi.confirm(settings)
    check(vault.session() == session)
    val pending = saved.optJSONObject("pending")
    val command = if (pending != null) {
        // The spent line disappears from mixing-inputs. Recheck access to the started batch instead.
        val batch = wifi.request(settings.origin, "/operations/$operation/measurements", token = session)
        check(batch.getString("operationId") == operation && batch.getString("versionId") == pending.getString("versionId") &&
            batch.getString("operationStatus") == "Операция не закрыта" && pending.getString("authorId") == author)
        check(vault.session() == session)
        if (action !is ConsumptionAction.Retry) {
            return ConsumptionView.Pending(pending.getString("key"), pending.getString("summary"))
        }
        check(action.key == pending.getString("key"))
        pending
    } else when (action) {
        ConsumptionAction.Open -> {
            val result = wifi.request(settings.origin, path, token = session)
            check(result.getString("operationId") == operation)
            val rows = result.getJSONArray("sources")
            return ConsumptionView.Choose(result.getString("versionId"),
                List(rows.length()) { ReservedPackage.read(rows.getJSONObject(it)) })
        }
        is ConsumptionAction.Preview -> {
            val input = action.input
            val result = wifi.request(settings.origin, "$path/preview", "POST", input.observation(), session)
            check(result.getBoolean("previewOnly") && result.getString("operationId") == operation &&
                result.getString("authorId") == author && result.getString("versionId") == input.version &&
                ReservedPackage.read(result.getJSONObject("source")) == input.source &&
                result.getString("quantity") == input.source.quantity && result.getString("remainingObserved") == input.remaining &&
                result.getString("lossObserved") == "0")
            return ConsumptionView.Preview(input, result.getString("calculatedRemaining"), result.getString("unexplained"))
        }
        is ConsumptionAction.Confirm -> {
            val input = action.input
            val source = input.source
            val time = Instant.now().toString()
            val body = input.observation().put("physicalActionId", UUID.randomUUID().toString())
                .put("positionId", source.position).put("lotId", source.lot).put("handlingUnitId", source.handlingUnit)
                .put("occurredAt", time)
            val summary = "${source.code} · партия ${source.lotNumber}\nРасход ${source.quantity} ${source.unit}" +
                "\nОстаток ${input.remaining} ${source.unit} · потери 0\n$time"
            val record = JSONObject().put("key", UUID.randomUUID().toString()).put("body", body.toString())
                .put("versionId", input.version).put("authorId", author).put("summary", summary)
            saved.put("pending", record)
            store()
            record
        }
        is ConsumptionAction.Retry -> error("Нет сохранённого расхода")
    }
    val raw = command.getString("body")
    check(vault.session() == session)
    val receipt = try {
        wifi.request(settings.origin, "$path/consume", "POST", token = session,
            idempotencyKey = command.getString("key"), rawBody = raw)
    } catch (failure: ApiRejected) {
        if (failure.status == 400 || failure.status == 409) {
            val rejected = saved.optJSONArray("rejected") ?: JSONArray()
            saved.put("rejected", rejected.put(command.put("code", failure.code).put("reason", failure.message)))
            saved.remove("pending")
            store()
        }
        throw failure
    }
    val original = JSONObject(raw)
    check(receipt.getString("operationId") == operation && receipt.getString("authorId") == author &&
        original.keys().asSequence().all { receipt.getString(it) == original.getString(it) } &&
        receipt.getString("reservedRemaining") == "0" && receipt.getString("receivedAt").isNotBlank())
    UUID.fromString(receipt.getString("eventId"))
    val movement = UUID.fromString(receipt.getString("movementId"))
    saved.remove("pending")
    store()
    return ConsumptionView.Posted(command.getString("summary"), movement.toString())
}

@Composable
internal fun ConsumptionControls(operation: String, stage: String, run: suspend (String, ConsumptionAction) -> ConsumptionView) {
    val scope = rememberCoroutineScope()
    var view by remember { mutableStateOf<ConsumptionView?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    fun submit(action: ConsumptionAction) {
        if (busy) return
        busy = true
        error = null
        scope.launch {
            try {
                view = run(operation, action)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                view = null
                error = when {
                    failure is ApiRejected && failure.status == 404 -> "Нет доступного резерва начатого замеса."
                    failure is ApiRejected -> failure.message
                    else -> "Нет подтверждения. Откройте расход снова по Wi-Fi."
                }
            } finally {
                busy = false
            }
        }
    }
    OutlinedButton(enabled = !busy, onClick = { submit(ConsumptionAction.Open) }) { Text("Расход · $stage") }
    error?.let { Text(it) }
    val current = view ?: return
    var selected by remember(current) { mutableStateOf<ReservedPackage?>(null) }
    var remaining by remember(selected) { mutableStateOf("") }
    var noLoss by remember(selected) { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = { if (!busy) view = null },
        title = { Text("Расход · $stage") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                when (current) {
                    is ConsumptionView.Choose -> {
                        Text("Выберите упаковку. Расходуется весь остаток строки резерва.")
                        for (row in current.sources) {
                            OutlinedButton(enabled = !busy && row.eligible, onClick = { selected = row }) {
                                Text("${row.code} · ${row.quantity} ${row.unit}")
                            }
                            if (!row.eligible) Text("Упаковка недоступна")
                        }
                        selected?.let { row ->
                            Text("Партия ${row.lotNumber} · ${row.code}")
                            OutlinedTextField(remaining, { remaining = it }, enabled = !busy,
                                label = { Text("Остаток в упаковке, ${row.unit}") })
                            OutlinedButton(enabled = !busy, onClick = { noLoss = !noLoss }) {
                                Text(if (noLoss) "Без потерь · подтверждено" else "Подтвердить отсутствие потерь")
                            }
                        }
                    }
                    is ConsumptionView.Preview -> {
                        val row = current.input.source
                        Text("Предварительный расчёт. Расход не проведён.")
                        Text("${row.code} · партия ${row.lotNumber}")
                        Text("К списанию ${row.quantity} ${row.unit} · потери 0")
                        Text("Указанный остаток ${current.input.remaining} ${row.unit}")
                        Text("Расчётный остаток ${current.calculated} ${row.unit}")
                        if (current.difference != "0") Text("Расхождение ${current.difference} ${row.unit}. Проведение недоступно.")
                    }
                    is ConsumptionView.Pending -> {
                        Text("Квитанция не получена. Повтор сохранит исходные данные и время.")
                        Text(current.summary)
                    }
                    is ConsumptionView.Posted -> {
                        Text("Расход подтверждён сервером")
                        Text(current.summary)
                        Text("Движение ${current.movement}")
                    }
                }
            }
        },
        confirmButton = {
            when (current) {
                is ConsumptionView.Choose -> selected?.let { row ->
                    val value = remaining.replace(',', '.')
                    OutlinedButton(enabled = !busy && noLoss && value.length <= 36 &&
                        value.matches(Regex("(0|[1-9][0-9]*)([.][0-9]+)?")), onClick = {
                        submit(ConsumptionAction.Preview(ConsumptionInput(current.version, row, value)))
                    }) { Text("Рассчитать без списания") }
                }
                is ConsumptionView.Preview -> if (current.difference == "0") {
                    OutlinedButton(enabled = !busy, onClick = { submit(ConsumptionAction.Confirm(current.input)) }) {
                        Text("Подтвердить расход онлайн")
                    }
                }
                is ConsumptionView.Pending -> OutlinedButton(enabled = !busy,
                    onClick = { submit(ConsumptionAction.Retry(current.key)) }) { Text("Повторить расход") }
                is ConsumptionView.Posted -> Unit
            }
        },
        dismissButton = { OutlinedButton(enabled = !busy, onClick = { view = null }) { Text("Закрыть") } },
    )
}
