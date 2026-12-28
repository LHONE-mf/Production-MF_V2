package ru.productionmf.v2

import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONObject
import java.util.UUID

internal data class QualityCommand(val key: String, val operation: String, val body: String,
    val position: String, val quantity: String, val unit: String)
internal data class QualityView(val outputs: List<JSONObject> = emptyList(), val pending: List<QualityCommand> = emptyList(),
    val message: String = "")

private fun JSONObject.id(field: String) = (get(field) as String).also { require(UUID.fromString(it).toString() == it) }
private fun JSONObject.label(field: String) = (get(field) as String).also { require(it.isNotBlank()) }

private fun details(row: JSONObject) = buildString {
    val source = row.getJSONObject("source")
    for (field in listOf("versionId", "resultEventId", "closeEventId", "outputLotId", "handlingUnitId")) source.id(field)
    row.id("operationId")
    row.id("positionId")
    appendLine("${row.label("sku")} · ${row.label("name")} · ${row.label("quantity")} ${row.label("unit")}")
    appendLine("Партия ${row.label("lotNumber")} · ${row.label("packageKind")} ${row.label("packageCode")}")
    appendLine("Версия ПЗ ${source.id("versionId")}")
    val holds = row.getJSONArray("holds").let { List(it.length(), it::getString) }
    require("production_pending" in holds)
    appendLine("Ожидает ОТК · ${holds.joinToString()}. Другие ограничения сохраняются.")
    val checks = row.getJSONArray("checks").objects()
    require(checks.isNotEmpty())
    for (check in checks) {
        val c = check.getJSONObject("criterion")
        val code = c.label("mixingIndicator")
        require(MixingIndicator.entries.any { it.code == code })
        val comparison = c.label("comparison")
        require(comparison in listOf("min", "max", "equal"))
        appendLine("${c.label("field")} · $code · ${c.label("method")} · $comparison ${c.label("value")} ${c.label("unit")}")
        val result = if (check.get("passed") as Boolean) "Соответствует" else "Не соответствует"
        appendLine("Факт ${check.label("value")} ${c.label("unit")} · $result")
        appendLine("Автор ${check.id("authorId")} · замер ${check.id("measurementId")}")
        if (!check.isNull("correctionId")) appendLine("Исправление ${check.id("correctionId")}")
    }
}

internal suspend fun productionQuality(wifi: WifiApi, vault: Vault, settings: ServerSettings, token: String,
    author: String, command: QualityCommand?): QualityView {
    val address = "production-quality"
    val pending = vault.criticalStart(settings, author, address)?.getJSONObject("pending") ?: JSONObject()
    val saved = pending.keys().asSequence().map { operation ->
        val item = pending.getJSONObject(operation)
        QualityCommand(item.id("key"), operation, item.label("body"), item.id("position"), item.label("quantity"), item.label("unit"))
    }.toList()
    wifi.confirm(settings)
    check(vault.session() == token && vault.settings() == settings)
    if (command == null) {
        val data = wifi.request(settings.origin, "/production-quality", token = token)
        check(data.id("authorId") == author && data.id("deviceId") == settings.deviceId)
        val outputs = data.getJSONArray("outputs").objects().filterNot { pending.has(it.id("operationId")) }
        outputs.forEach { details(it) }
        return QualityView(outputs, saved, message = if (outputs.isEmpty() && saved.isEmpty()) "Нет доступных выходов для решения" else "")
    }
    val (key, operation, body, position, quantity, unit) = command
    val original = JSONObject().put("key", key).put("operation", operation).put("body", body)
        .put("position", position).put("quantity", quantity).put("unit", unit)
    fun store(record: JSONObject) = vault.saveCriticalStart(settings, token, author, address, record.put("pending", pending))
    if (pending.has(operation)) check(command in saved)
    else {
        pending.put(operation, original)
        store(JSONObject())
    }
    val ack = try {
        wifi.request(settings.origin, "/operations/$operation/production-quality", "POST", token = token,
            idempotencyKey = key, rawBody = body)
    } catch (failure: ApiRejected) {
        if (failure.status != 400 && failure.status != 409) throw failure
        pending.remove(operation)
        store(JSONObject().put("rejected", original))
        return QualityView(message = failure.message.orEmpty() + ". Обновите список.")
    }
    val expected = JSONObject(body).put("requestId", key).put("operationId", operation).put("authorId", author)
        .put("deviceId", settings.deviceId).put("positionId", position).put("quantity", quantity).put("unit", unit)
    for (field in expected.keys()) check(expected.get(field) == ack.get(field))
    val event = ack.id("eventId")
    pending.remove(operation)
    store(JSONObject().put("command", original).put("receipt", ack))
    return QualityView(message = "Решение подтверждено сервером · $event")
}

@Composable
internal fun ProductionQualityScreen(load: suspend (QualityCommand?) -> QualityView) {
    var revision by remember { mutableIntStateOf(0) }
    var sending by remember { mutableStateOf<QualityCommand?>(null) }
    var view by remember { mutableStateOf<QualityView?>(null) }
    fun run(command: QualityCommand?) {
        view = null
        sending = command
        revision++
    }
    LaunchedEffect(revision) {
        view = try {
            load(sending)
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            QualityView(pending = listOfNotNull(sending), message = "Нет квитанции ОТК. Проверьте Wi-Fi и сеанс.")
        }
    }
    Text("Производственный контроль")
    val current = view ?: return Text("Проверка по Wi-Fi…")
    if (current.message.isNotEmpty()) Text(current.message)
    OutlinedButton(onClick = { run(null) }) { Text("Обновить выходы") }
    current.pending.forEach {
        Text("Запрос ${it.key}")
        OutlinedButton(onClick = { run(it) }) { Text("Повторить исходное решение") }
    }
    for (row in current.outputs) key(revision, row.id("positionId")) {
        Text(details(row))
        var reason by remember { mutableStateOf("") }
        var decision by remember { mutableStateOf<String?>(null) }
        OutlinedTextField(reason, { if (it.length <= 800) reason = it }, label = { Text("Основание решения") })
        for ((code, label) in listOf("positive" to "Допустить", "negative" to "Отклонить")) {
            OutlinedButton(enabled = reason.isNotBlank(), onClick = { decision = code }) { Text(label) }
            if (decision == code) AlertDialog(
                onDismissRequest = { decision = null },
                text = { Text("$label всю партию ${row.label("lotNumber")} · ${row.label("quantity")} ${row.label("unit")}?\n$reason") },
                confirmButton = {
                    OutlinedButton(onClick = {
                        val body = JSONObject(row.getJSONObject("source").toString()).put("conclusion", code).put("reason", reason.trim())
                        run(QualityCommand(UUID.randomUUID().toString(), row.id("operationId"), body.toString(),
                            row.id("positionId"), row.label("quantity"), row.label("unit")))
                    }) { Text("Подтвердить решение") }
                },
                dismissButton = { OutlinedButton(onClick = { decision = null }) { Text("Отмена") } })
        }
    }
}
