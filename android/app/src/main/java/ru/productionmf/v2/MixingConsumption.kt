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

private val massUnits = setOf("mg", "g", "kg", "t", "мг", "г", "кг", "т")
private val decimal = Regex("(0|[1-9][0-9]*)([.][0-9]+)?")
internal fun String.validObservation() = length <= 36 && matches(decimal)

private fun reserveAfter(reserved: String, quantity: String, loss: String) =
    (reserved.toBigDecimal() - quantity.toBigDecimal() - loss.toBigDecimal()).stripTrailingZeros().toPlainString()

private fun String.validReason() = codePointCount(0, length) <= 500 && '\u0000' !in this &&
    any { !it.isWhitespace() && it != '\uFEFF' }

internal class ConsumptionInput private constructor(
    val version: String, val source: ReservedPackage, val remaining: String, val quantity: String,
    val loss: String, val lossReason: String?,
) {
    val reservedAfter = reserveAfter(source.quantity, quantity, loss)

    companion object {
        fun read(version: String, source: ReservedPackage, remaining: String, amount: String? = null,
                 loss: String? = null, reason: String = ""): ConsumptionInput? {
            val quantity = amount?.replace(',', '.') ?: source.quantity
            val observed = remaining.replace(',', '.')
            if (!observed.validObservation() || !quantity.validObservation()) return null
            val used = quantity.toBigDecimal()
            val limit = source.quantity.toBigDecimal()
            if (used.signum() <= 0 || (amount != null && (source.unit !in massUnits || used >= limit))) return null
            if (loss == null) return ConsumptionInput(version, source, observed, quantity, "0", null)
            val lost = loss.replace(',', '.')
            if (source.unit !in massUnits || !lost.validObservation() || !reason.validReason()) return null
            val mass = lost.toBigDecimal()
            if (mass.signum() <= 0 || used + mass > limit) return null
            return ConsumptionInput(version, source, observed, quantity, lost, reason)
        }
    }

    fun observation() = JSONObject().put("versionId", version).put("reservationId", source.reservation)
        .put("unit", source.unit).put("quantity", quantity).put("remainingObserved", remaining)
        .put("lossObserved", loss)

    fun confirmation(time: String) = observation().put("physicalActionId", UUID.randomUUID().toString())
        .put("positionId", source.position).put("lotId", source.lot).put("handlingUnitId", source.handlingUnit)
        .put("occurredAt", time).apply {
            if (reservedAfter != "0" || lossReason != null) put("expectedReservedRemaining", source.quantity)
            if (lossReason != null) put("lossReason", lossReason)
        }
}

internal sealed interface ConsumptionAction {
    data object Open : ConsumptionAction
    data object History : ConsumptionAction
    data class Preview(val input: ConsumptionInput) : ConsumptionAction
    data class Confirm(val input: ConsumptionInput) : ConsumptionAction
    data class Retry(val key: String) : ConsumptionAction
}

internal data class RejectedConsumption(val summary: String, val reason: String, val key: String, val body: String)

internal sealed interface ConsumptionView {
    data class History(val entries: List<RejectedConsumption>) : ConsumptionView
    data class Choose(val version: String, val sources: List<ReservedPackage>) : ConsumptionView
    data class Preview(val input: ConsumptionInput, val calculated: String, val difference: String) : ConsumptionView
    data class Pending(val key: String, val summary: String) : ConsumptionView
    data class Posted(val summary: String, val movement: String, val reserved: String) : ConsumptionView
}

private fun rejectedConsumptions(saved: JSONObject, author: String, version: String): ConsumptionView.History {
    val records = saved.optJSONArray("rejected") ?: JSONArray()
    return ConsumptionView.History(buildList {
        for (index in records.length() - 1 downTo 0) {
            val record = records.getJSONObject(index)
            if (record.getString("authorId") != author || record.getString("versionId") != version) continue
            val body = record.getString("body")
            if (JSONObject(body).getString("versionId") != version) continue
            add(RejectedConsumption(record.getString("summary"), record.getString("reason"),
                record.getString("key"), body))
        }
    })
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
    // Spent lines disappear from mixing-inputs. Verify the current assignment and batch independently.
    suspend fun currentVersion(): String {
        val batch = wifi.request(settings.origin, "/operations/$operation/measurements", token = session)
        check(batch.getString("operationId") == operation && batch.getString("operationStatus") == "Операция не закрыта" &&
            batch.getString("startAuthorizationId").isNotBlank())
        check(vault.session() == session && vault.settings() == settings)
        return batch.getString("versionId")
    }
    val command = if (pending != null && action != ConsumptionAction.History) {
        check(currentVersion() == pending.getString("versionId") && pending.getString("authorId") == author)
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
                result.getString("quantity") == input.quantity && result.getString("remainingObserved") == input.remaining &&
                result.getString("lossObserved") == input.loss)
            if (ReservedPackage.read(result.getJSONObject("source")) != input.source) {
                throw ApiRejected(409, "version_stale", "Резерв изменился. Откройте расход заново.")
            }
            return ConsumptionView.Preview(input, result.getString("calculatedRemaining"), result.getString("unexplained"))
        }
        is ConsumptionAction.Confirm -> {
            val input = action.input
            val source = input.source
            val time = Instant.now().toString()
            val body = input.confirmation(time)
            val summary = "${source.code} · партия ${source.lotNumber}\nРасход ${input.quantity} ${source.unit}" +
                "\nОстаток ${input.remaining} ${source.unit} · потери ${input.loss}" +
                (input.lossReason?.let { " ${source.unit}\nПричина: $it" } ?: "") + "\n$time"
            val record = JSONObject().put("key", UUID.randomUUID().toString()).put("body", body.toString())
                .put("versionId", input.version).put("authorId", author).put("summary", summary)
            saved.put("pending", record)
            store()
            record
        }
        ConsumptionAction.History -> {
            val version = currentVersion()
            check(OfflinePermit.restore(settings, checkNotNull(vault.activePermit(session))).author == author)
            return rejectedConsumptions(saved, author, version)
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
    val reserved = receipt.getString("reservedRemaining")
    val expected = if (original.has("expectedReservedRemaining"))
        reserveAfter(original.getString("expectedReservedRemaining"), original.getString("quantity"),
            original.getString("lossObserved")) else "0"
    check(receipt.getString("operationId") == operation && receipt.getString("authorId") == author &&
        original.keys().asSequence().all { receipt.getString(it) == original.getString(it) } &&
        reserved == expected && receipt.getString("receivedAt").isNotBlank())
    UUID.fromString(receipt.getString("eventId"))
    val movement = UUID.fromString(receipt.getString("movementId"))
    saved.remove("pending")
    store()
    return ConsumptionView.Posted(command.getString("summary"), movement.toString(), "$reserved ${original.getString("unit")}")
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
    OutlinedButton(enabled = !busy, onClick = { submit(ConsumptionAction.History) }) {
        Text("История отказов · $stage")
    }
    error?.let { Text(it) }
    val current = view ?: return
    var selected by remember(current) { mutableStateOf<ReservedPackage?>(null) }
    var amount by remember(selected) { mutableStateOf<String?>(null) }
    var remaining by remember(selected) { mutableStateOf("") }
    var noLoss by remember(selected) { mutableStateOf(false) }
    var loss by remember(selected) { mutableStateOf<String?>(null) }
    var reason by remember(selected) { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = { if (!busy) view = null },
        title = { Text(if (current is ConsumptionView.History) "Отклонённые расходы · $stage" else "Расход · $stage") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                when (current) {
                    is ConsumptionView.History -> {
                        if (current.entries.isEmpty()) Text("У вас нет отказов по этой версии ПЗ.")
                        for (entry in current.entries) {
                            var expanded by remember(entry) { mutableStateOf(false) }
                            Text(entry.summary)
                            Text("Причина отказа")
                            Text(entry.reason)
                            OutlinedButton(onClick = { expanded = !expanded }) {
                                Text(if (expanded) "Скрыть оригинал" else "Показать оригинал")
                            }
                            if (expanded) {
                                Text("Ключ команды ${entry.key}")
                                Text(entry.body)
                            }
                        }
                    }
                    is ConsumptionView.Choose -> {
                        Text("Выберите упаковку. Указан остаток резерва.")
                        for (row in current.sources) {
                            OutlinedButton(enabled = !busy && row.eligible, onClick = { selected = row }) {
                                Text("${row.code} · ${row.quantity} ${row.unit}")
                            }
                            if (!row.eligible) Text("Упаковка недоступна")
                        }
                        selected?.let { row ->
                            Text("Партия ${row.lotNumber} · ${row.code}")
                            if (row.unit in massUnits && loss == null) {
                                OutlinedButton(enabled = !busy, onClick = {
                                    amount = if (amount == null) "" else null
                                    remaining = ""
                                    noLoss = false
                                }) { Text(if (amount == null) "Указать часть" else "Весь резерв строки") }
                            }
                            if (amount == null) Text("Расход всего резерва строки · ${row.quantity} ${row.unit}")
                            else OutlinedTextField(amount.orEmpty(), { amount = it; noLoss = false }, enabled = !busy,
                                label = { Text("Фактический расход, ${row.unit}") },
                                supportingText = { Text("Больше нуля и меньше ${row.quantity} ${row.unit}") })
                            OutlinedTextField(remaining, { remaining = it; noLoss = false }, enabled = !busy,
                                label = { Text("Остаток в упаковке, ${row.unit}") })
                            if (loss == null) {
                                OutlinedButton(enabled = !busy, onClick = { noLoss = !noLoss }) {
                                    Text(if (noLoss) "Без потерь · подтверждено" else "Подтвердить отсутствие потерь")
                                }
                            } else {
                                OutlinedTextField(loss.orEmpty(), { loss = it }, enabled = !busy,
                                    label = { Text("Потери подготовки, ${row.unit}") },
                                    supportingText = { Text("В замес и на потери вместе — не более ${row.quantity} ${row.unit}") })
                                OutlinedTextField(reason, { reason = it }, enabled = !busy,
                                    label = { Text("Причина потерь") },
                                    supportingText = { Text("Обязательно, до 500 символов") })
                            }
                            if (row.unit in massUnits) OutlinedButton(enabled = !busy, onClick = {
                                if (amount == null) amount = ""
                                loss = if (loss == null) "" else null
                                reason = ""
                                noLoss = false
                            }) { Text(if (loss == null) "Указать потери подготовки" else "Вернуться к расходу без потерь") }
                        }
                    }
                    is ConsumptionView.Preview -> {
                        val row = current.input.source
                        Text("Предварительный расчёт. Расход не проведён.")
                        Text("${row.code} · партия ${row.lotNumber}")
                        val reasonText = current.input.lossReason
                        if (reasonText == null) Text("К списанию ${current.input.quantity} ${row.unit} · потери 0")
                        else {
                            Text("В замес ${current.input.quantity} ${row.unit}")
                            Text("Потери подготовки ${current.input.loss} ${row.unit}")
                            Text("Причина: $reasonText")
                        }
                        Text("Останется в резерве ${current.input.reservedAfter} ${row.unit}")
                        Text("Указанный остаток ${current.input.remaining} ${row.unit}")
                        if (reasonText == null) Text("Расчётный остаток ${current.calculated} ${row.unit}")
                        else Text("До учёта потерь ${current.calculated} ${row.unit}")
                        if (current.difference != "0") Text("Расхождение ${current.difference} ${row.unit}. Проведение недоступно.")
                    }
                    is ConsumptionView.Pending -> {
                        Text("Квитанция не получена. Повтор сохранит исходные данные и время.")
                        Text(current.summary)
                    }
                    is ConsumptionView.Posted -> {
                        Text("Расход подтверждён сервером")
                        Text(current.summary)
                        Text("Остаток резерва по квитанции ${current.reserved}")
                        Text("Движение ${current.movement}")
                    }
                }
            }
        },
        confirmButton = {
            when (current) {
                is ConsumptionView.Choose -> selected?.let { row ->
                    val input = if (noLoss || loss != null)
                        ConsumptionInput.read(current.version, row, remaining, amount, loss, reason) else null
                    OutlinedButton(enabled = !busy && input != null, onClick = {
                        if (input != null) submit(ConsumptionAction.Preview(input))
                    }) { Text("Рассчитать без списания") }
                }
                is ConsumptionView.Preview -> if (current.difference == "0") {
                    OutlinedButton(enabled = !busy, onClick = { submit(ConsumptionAction.Confirm(current.input)) }) {
                        Text(if (current.input.lossReason == null) "Подтвердить расход онлайн" else "Подтвердить расход и потери онлайн")
                    }
                }
                is ConsumptionView.Pending -> OutlinedButton(enabled = !busy,
                    onClick = { submit(ConsumptionAction.Retry(current.key)) }) { Text("Повторить расход") }
                is ConsumptionView.History, is ConsumptionView.Posted -> Unit
            }
        },
        dismissButton = { OutlinedButton(enabled = !busy, onClick = { view = null }) { Text("Закрыть") } },
    )
}
