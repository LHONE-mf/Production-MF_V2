package ru.productionmf.v2

import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import org.json.JSONObject
import java.util.UUID

internal data class CloseCommand(val operation: String, val key: String, val body: String)
internal data class CloseState(val pending: CloseCommand? = null, val message: String = "")

internal suspend fun closeMix(wifi: WifiApi, vault: Vault, settings: ServerSettings, token: String,
    author: String, workshop: String, command: CloseCommand?): CloseState {
    val address = "close:$workshop"
    val saved = vault.criticalStart(settings, author, address)?.optJSONObject("pending")?.let {
        CloseCommand(it.getString("operation"), it.getString("key"), it.getString("body"))
    }
    if (command == null || saved != null && saved != command) return CloseState(saved)
    val (operation, key, body) = command
    wifi.confirm(settings)
    check(vault.session() == token && vault.settings() == settings)
    val original = JSONObject().put("operation", operation).put("key", key).put("body", body)
    fun store(record: JSONObject) = vault.saveCriticalStart(settings, token, author, address, record)
    if (saved == null) store(JSONObject().put("pending", original))
    val ack = try {
        wifi.request(settings.origin, "/operations/$operation/close", "POST", token = token,
            idempotencyKey = key, rawBody = body)
    } catch (failure: ApiRejected) {
        if (failure.status != 400 && failure.status != 409) throw failure
        store(JSONObject().put("rejected", original))
        return CloseState(message = failure.message.orEmpty() + ". Обновите журнал.")
    }
    val input = JSONObject(body)
    check(ack.getString("requestId") == key && ack.getString("operationId") == operation &&
        ack.getString("authorId") == author && ack.getString("deviceId") == settings.deviceId &&
        listOf("versionId", "submissionEventId").all { ack.getString(it) == input.getString(it) })
    for (field in listOf("movementId", "outputLotId", "eventId")) UUID.fromString(ack.getString(field))
    store(JSONObject().put("command", original).put("receipt", ack))
    return CloseState(message = "Приход подтверждён сервером · " + ack.getString("movementId"))
}

@Composable
internal fun CloseForm(journal: JSONObject, read: suspend (String) -> JSONObject, send: (CloseCommand) -> Unit) {
    val operation = journal.getString("operationId")
    val version = journal.optString("requirementsVersionId", journal.getString("versionId"))
    Text("Версия ПЗ $version")
    var output by remember(journal) { mutableStateOf<JSONObject?>(null) }
    var message by remember(journal) { mutableStateOf("Проверка условий закрытия…") }
    LaunchedEffect(journal) {
        try {
            val review = read(operation)
            val last = journal.getJSONObject("latestSubmission")
            val comparison = journal.getJSONObject("submissionReview")
            val mass = journal.getJSONArray("measurements").objects().single {
                it.getString("measurementId") == journal.getString("suspensionMassMeasurementId")
            }
            val balance = journal.getJSONObject("balance")
            check(comparison.getString("eventId") == last.getString("eventId") &&
                comparison.opt("matchesSubmittedReadings") == true && comparison.opt("matchesSubmittedDraws") == true &&
                journal.getJSONArray("reviewGaps").length() == 0 && journal.opt("hasMissingConsumptionFact") == false &&
                mass.getString("measurementPurpose") == "suspension_mass" && last.getString("authorId").isNotBlank() &&
                listOf("value", "unit", "authorId").all { mass.getString(it).isNotBlank() } &&
                balance.getString("chargedMg").isNotBlank() && balance.getString("differenceMg").isNotBlank())
            check(review.opt("closed") == false && review.getString("operationId") == operation &&
                review.getString("versionId") == version && last.opt("stale") == false &&
                review.getString("submissionEventId") == last.getString("eventId") &&
                review.opt("qcRequired") is Boolean && review.getJSONArray("locations").objects().let {
                    it.isNotEmpty() && it.all { row -> row.getString("code").isNotBlank() && row.getString("id").isNotBlank() }
                } && listOf("sku", "name", "mixType", "quantity", "unit", "itemId").all { review.getString(it).isNotBlank() })
            output = review
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            message = if (e is ApiRejected && e.status == 409) e.message.orEmpty() else "Закрытие недоступно. Обновите журнал."
        }
    }
    val data = output
    if (data == null) {
        Text(message)
        return
    }
    var location by remember { mutableStateOf("") }
    var lot by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var kind by remember { mutableStateOf("") }
    var confirm by remember { mutableStateOf(false) }
    Text("Выход ${data.getString("mixType")} · ${data.getString("sku")} · ${data.getString("name")} · " +
        "${data.getString("quantity")} ${data.getString("unit")}")
    Text(if (data.getBoolean("qcRequired")) "До допуска ОТК остаток недоступен." else "ОТК не требуется.")
    for (row in data.getJSONArray("locations").objects()) {
        val id = row.getString("id")
        OutlinedButton(enabled = !confirm, onClick = { location = id }) {
            Text((if (location == id) "Выбрано · " else "Место прихода · ") + row.getString("code"))
        }
    }
    OutlinedTextField(lot, { lot = it }, enabled = !confirm, label = { Text("Номер партии") }, singleLine = true)
    OutlinedTextField(code, { code = it }, enabled = !confirm, label = { Text("Код упаковки") }, singleLine = true)
    OutlinedTextField(kind, { kind = it }, enabled = !confirm, label = { Text("Вид упаковки") }, singleLine = true)
    if (!confirm) {
        OutlinedButton(enabled = location.isNotEmpty() && listOf(lot, code, kind).all { it.length in 1..120 && it == it.trim() },
            onClick = { confirm = true }) { Text("Закрыть замес") }
    } else {
        Text("Подтверждаю массу и расхождение. Оформить один приход?")
        OutlinedButton(onClick = { confirm = false }) { Text("Вернуться к вводу") }
        OutlinedButton(onClick = {
            val body = JSONObject().put("versionId", version).put("decision", "close")
                .put("submissionEventId", data.getString("submissionEventId")).put("locationId", location)
                .put("lotNumber", lot).put("packageCode", code).put("packageKind", kind)
            send(CloseCommand(operation, UUID.randomUUID().toString(), body.toString()))
        }) { Text("Подтвердить закрытие") }
    }
}
