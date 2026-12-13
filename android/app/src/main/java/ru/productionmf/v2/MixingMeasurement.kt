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
import org.json.JSONObject
import java.time.Instant
import java.util.UUID

internal data class MeasurementInput(
    val version: String, val authorization: String, val pendingId: String? = null,
    val parameter: String = "", val value: String = "", val unit: String = "", val context: String = "",
    val originalTime: String? = null,
) {
    fun valid() = parameter.isNotBlank() && parameter.length <= 160 && unit.isNotBlank() &&
        unit.length <= 32 && context.length <= 400 && value.length <= 36 &&
        value.matches(Regex("-?(0|[1-9][0-9]*)([.,][0-9]+)?"))

    fun body(id: String): String {
        require(valid())
        val sample = JSONObject()
        if (context.isNotBlank()) sample.put("context", context)
        return JSONObject().put("versionId", version).put("startAuthorizationId", authorization)
            .put("measurementId", id).put("parameter", parameter).put("unit", unit)
            .put("value", value.replace(',', '.')).put("sampleContext", sample)
            .put("occurredAt", Instant.now().toString()).toString()
    }
}

internal data class MeasurementView(val input: MeasurementInput, val confirmedAt: String? = null)

internal suspend fun mixingMeasurement(
    wifi: WifiApi, vault: Vault, settings: ServerSettings, session: String, author: String,
    operationId: String, input: MeasurementInput?,
): MeasurementView {
    wifi.confirm(settings)
    val path = "/operations/$operationId/measurements"
    val batch = wifi.request(settings.origin, path, token = session)
    check(batch.getString("operationId") == operationId && batch.getString("operationStatus") == "Операция не закрыта")
    val version = batch.getString("versionId")
    val authorization = batch.getString("startAuthorizationId")
    val address = "measurement:$operationId"
    val saved = vault.criticalStart(settings, author, address) ?: JSONObject()
    val pending = saved.optJSONObject("pending")
    val id = pending?.getString("id")
    val original = pending?.let { JSONObject(it.getString("body")) }
    check(original == null || original.getString("versionId") == version &&
        original.getString("startAuthorizationId") == authorization)
    if (input == null) {
        return MeasurementView(if (original == null) MeasurementInput(version, authorization)
            else MeasurementInput(version, authorization, id, original.getString("parameter"),
                original.getString("value"), original.getString("unit"), original.getJSONObject("sampleContext").optString("context"),
                original.getString("occurredAt")))
    }
    check(input.version == version && input.authorization == authorization && input.pendingId == id)
    fun store() = vault.saveCriticalStart(settings, session, author, address, saved)
    val key = id ?: UUID.randomUUID().toString()
    val body = pending?.getString("body") ?: input.body(key).also {
        saved.put("pending", JSONObject().put("id", key).put("body", it))
        store()
    }
    check(vault.session() == session)
    val receipt = try {
        wifi.request(settings.origin, path, "POST", token = session, idempotencyKey = key, rawBody = body)
    } catch (failure: ApiRejected) {
        if (failure.status == 400 && failure.code == "invalid_request") {
            saved.remove("pending")
            store()
        }
        throw failure
    }
    val occurredAt = JSONObject(body).getString("occurredAt")
    check(receipt.getString("operationId") == operationId && receipt.getString("versionId") == version &&
        receipt.getString("startAuthorizationId") == authorization && receipt.getString("measurementId") == key &&
        receipt.getString("authorId") == author && receipt.getString("occurredAt") == occurredAt &&
        receipt.getString("eventId").isNotBlank() && receipt.getString("receivedAt").isNotBlank())
    saved.remove("pending")
    store()
    return MeasurementView(input, occurredAt)
}

@Composable
internal fun MeasurementControls(
    operationId: String, stage: String, run: suspend (String, MeasurementInput?) -> MeasurementView,
) {
    val scope = rememberCoroutineScope()
    var view by remember { mutableStateOf<MeasurementView?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    fun submit(input: MeasurementInput?) {
        if (busy) return
        busy = true
        error = null
        scope.launch {
            try {
                view = run(operationId, input)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                view = null
                error = when {
                    failure is ApiRejected && failure.status == 404 -> "Замес не начат или недоступен."
                    failure is ApiRejected -> failure.message
                    else -> "Нет подтверждения. Откройте измерение снова по Wi-Fi для проверки и повтора."
                }
            } finally {
                busy = false
            }
        }
    }
    OutlinedButton(enabled = !busy, onClick = { submit(null) }) { Text("Измерение · $stage") }
    error?.let { Text(it) }
    // Several fields can change before Compose redraws the dialog.
    fun edit(change: MeasurementInput.() -> MeasurementInput) {
        val latest = view ?: return
        if (!busy && latest.input.pendingId == null && latest.confirmedAt == null) {
            view = latest.copy(input = latest.input.change())
        }
    }
    val current = view ?: return
    val input = current.input
    val editable = !busy && input.pendingId == null && current.confirmedAt == null
    AlertDialog(
        onDismissRequest = { if (!busy) view = null },
        title = { Text("Измерение · $stage") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Text("Операция не закрыта")
                if (current.confirmedAt != null) {
                    Text("Измерение подтверждено сервером")
                    Text(current.confirmedAt)
                } else if (input.pendingId != null) {
                    Text("Нет квитанции. Повтор сохранит исходные данные и время.")
                    input.originalTime?.let { Text(it) }
                } else Text("Укажите параметр, число и единицу. Время фиксируется при отправке.")
                OutlinedTextField(input.parameter, { text -> edit { copy(parameter = text) } },
                    enabled = editable, label = { Text("Параметр") })
                OutlinedTextField(input.value, { text -> edit { copy(value = text) } },
                    enabled = editable, label = { Text("Числовое значение") })
                OutlinedTextField(input.unit, { text -> edit { copy(unit = text) } },
                    enabled = editable, label = { Text("Единица") })
                OutlinedTextField(input.context, { text -> edit { copy(context = text) } },
                    enabled = editable, label = { Text("Контекст пробы") })
            }
        },
        confirmButton = {
            if (current.confirmedAt == null) OutlinedButton(enabled = !busy && input.valid(), onClick = {
                view?.input?.takeIf { it.valid() }?.let { submit(it) }
            }) {
                Text(if (input.pendingId == null) "Отправить измерение" else "Повторить измерение")
            }
        },
        dismissButton = { OutlinedButton(enabled = !busy, onClick = { view = null }) { Text("Закрыть") } },
    )
}
