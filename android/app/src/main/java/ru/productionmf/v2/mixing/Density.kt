package ru.productionmf.v2

import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.Modifier
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONObject
import java.util.UUID

internal data class DensityCommand(val key: String, val operation: String, val label: String, val body: String)
internal data class DensityView(val rows: List<JSONObject> = emptyList(), val pending: List<DensityCommand> = emptyList(),
    val message: String = "")

private fun JSONObject.uuid(name: String) = (get(name) as String).also { require(UUID.fromString(it).toString() == it) }
private val decimal = Regex("-?(0|[1-9][0-9]*)(\\.[0-9]+)?")

internal suspend fun proposeDensity(wifi: WifiApi, vault: Vault, settings: ServerSettings, token: String,
    author: String, command: DensityCommand?): DensityView {
    fun checkSession() {
        check(vault.session() == token && vault.settings() == settings)
        check(OfflinePermit.restore(settings, checkNotNull(vault.activePermit(token))).author == author)
    }
    wifi.confirm(settings)
    checkSession()
    val data = wifi.request(settings.origin, "/production-quality/density", token = token)
    check(data.uuid("authorId") == author && data.uuid("deviceId") == settings.deviceId)
    checkSession()
    val address = "density"
    val journal = vault.criticalStart(settings, author, address) ?: JSONObject()
    val pending = journal.optJSONObject("pending") ?: JSONObject()
    val saved = pending.keys().asSequence().map { operation ->
        val item = pending.getJSONObject(operation)
        DensityCommand(item.uuid("key"), operation, item.getString("label"), item.getString("body"))
    }.toList()
    val rows = data.getJSONArray("outputs").objects().filterNot { pending.has(it.uuid("operationId")) }
    for (row in rows) {
        val reading = row.getJSONArray("checks").objects().single()
        check(reading.uuid("authorId") == author && reading.getJSONObject("criterion").getString("mixingIndicator") == "density")
        reading.uuid("measurementId")
        require(decimal.matches(reading.getString("value")))
        val source = row.getJSONObject("source")
        for (field in listOf("versionId", "resultEventId", "closeEventId", "outputLotId", "handlingUnitId")) source.uuid(field)
        require(source.length() == 5)
    }
    if (command == null) return DensityView(rows, saved,
        if (rows.isEmpty() && saved.isEmpty()) "Нет доступных замеров" else "")

    val (key, operation, label, body) = command
    val input = JSONObject(body)
    fun store() {
        checkSession()
        vault.saveCriticalStart(settings, token, author, address, journal.put("pending", pending))
    }
    // A committed proposal disappears from GET. Only the exact saved POST can recover its receipt.
    if (pending.has(operation)) check(command in saved)
    else {
        check(!journal.has(key))
        val row = rows.single { it.uuid("operationId") == operation }
        val reading = row.getJSONArray("checks").getJSONObject(0)
        val source = row.getJSONObject("source")
        check(source.keys().asSequence().all { input.get(it) == source.get(it) } &&
            input.get("measurementId") == reading.get("measurementId") && input.get("oldValue") == reading.get("value"))
        pending.put(operation, JSONObject().put("key", key).put("label", label).put("body", body))
        store()
    }
    currentCoroutineContext().ensureActive()
    val original = pending.getJSONObject(operation)
    val ack = try {
        wifi.request(settings.origin, "/operations/$operation/density", "POST", token = token,
            idempotencyKey = key, rawBody = body)
    } catch (failure: ApiRejected) {
        if (failure.status != 400 && failure.status != 409) throw failure
        pending.remove(operation)
        journal.put(key, original.put("operation", operation).put("rejected", failure.code))
        store()
        return DensityView(message = "Предложение отклонено. Обновите список замеров.")
    }
    check(ack.uuid("requestId") == key && ack.uuid("operationId") == operation && ack.uuid("authorId") == author &&
        ack.uuid("deviceId") == settings.deviceId && input.keys().asSequence().all { input.get(it) == ack.get(it) })
    ack.uuid("positionId")
    require(ack.getString("quantity").toBigDecimal().signum() > 0 && ack.getString("unit").isNotBlank())
    val event = ack.uuid("eventId")
    pending.remove(operation)
    journal.put(key, original.put("receipt", ack))
    store()
    return DensityView(message = "Предложение принято сервером · $event. Требуются утверждение и отдельное заключение ОТК.")
}

@Composable
internal fun DensityScreen(load: suspend (DensityCommand?) -> DensityView) {
    var revision by remember { mutableIntStateOf(0) }
    var sending by remember { mutableStateOf<DensityCommand?>(null) }
    var view by remember { mutableStateOf<DensityView?>(null) }
    fun run(command: DensityCommand?) {
        view = null
        sending = command
        revision++
    }
    LaunchedEffect(revision) {
        view = try {
            load(sending)
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            DensityView(message = "Нет подтверждения. Проверьте Wi-Fi и сеанс, обновите список.")
        }
    }
    Text("Плотность · закрытые замесы")
    val current = view ?: return Text("Проверка по Wi-Fi…")
    if (current.message.isNotEmpty()) Text(current.message)
    OutlinedButton(onClick = { run(null) }) { Text("Обновить замеры") }
    for (command in current.pending) {
        Text(command.label)
        Text(summary(command))
        OutlinedButton(onClick = { run(command) }) { Text("Повторить исходное предложение") }
    }
    for (row in current.rows) key(revision, row.getString("operationId")) {
        DensityForm(row) { run(it) }
    }
}

private fun summary(command: DensityCommand) = with(JSONObject(command.body)) {
    "${getString("oldValue")} → ${getString("newValue")}\n${getString("reason")}"
}

@Composable
private fun DensityForm(row: JSONObject, send: (DensityCommand) -> Unit) {
    val reading = row.getJSONArray("checks").getJSONObject(0)
    val old = reading.getString("value")
    val unit = reading.getJSONObject("criterion").getString("unit")
    val label = "Партия ${row.getString("lotNumber")} · ${row.getString("packageCode")}"
    var value by remember { mutableStateOf("") }
    var reason by remember { mutableStateOf("") }
    var review by remember { mutableStateOf<DensityCommand?>(null) }
    Text(label)
    Text("Исходная плотность $old $unit")
    OutlinedTextField(value, { value = it.replace(',', '.') }, label = { Text("Новая плотность, $unit") }, singleLine = true)
    OutlinedTextField(reason, { reason = it }, label = { Text("Причина исправления") })
    val valid = value.length <= 36 && decimal.matches(value) && value.toBigDecimal().compareTo(old.toBigDecimal()) != 0 &&
        reason.isNotBlank() && reason.length <= 800 && '\u0000' !in reason
    OutlinedButton(enabled = valid, onClick = {
        val body = JSONObject(row.getJSONObject("source").toString()).put("measurementId", reading.getString("measurementId"))
            .put("oldValue", old).put("newValue", value).put("reason", reason.trim())
        review = DensityCommand(UUID.randomUUID().toString(), row.getString("operationId"), label, body.toString())
    }) { Text("Проверить предложение") }
    review?.let { command ->
        AlertDialog(onDismissRequest = { review = null }, title = { Text("Предложить исправление?") },
            text = { Text("$label\nПлотность ($unit)\n${summary(command)}\nЗамес останется закрытым. Допуск ОТК отдельно.", Modifier.verticalScroll(rememberScrollState())) },
            confirmButton = { OutlinedButton(onClick = { review = null; send(command) }) { Text("Отправить предложение") } },
            dismissButton = { OutlinedButton(onClick = { review = null }) { Text("Отмена") } })
    }
}
