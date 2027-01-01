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
import java.io.IOException
import java.time.Instant
import java.util.UUID

internal enum class MixingIndicator(val code: String, val label: String) {
    Viscosity("viscosity", "Вязкость"),
    Density("density", "Плотность"),
    GrindFineness("grind_fineness", "Тонкость помола"),
    DrySolidsFraction("dry_solids_fraction", "Доля сухого остатка"),
}

internal data class MeasurementInput(
    val version: String, val authorization: String, val pendingId: String? = null,
    val parameter: String = "", val value: String = "", val unit: String = "", val context: String = "",
    val originalTime: String? = null, val mixingIndicator: MixingIndicator? = null, val suspension: Boolean = false, val method: String = "",
) {
    fun valid() = parameter.isNotBlank() && parameter.length <= 160 && unit.isNotBlank() &&
        unit.length <= 32 && method.length <= 400 && context.length <= 400 && value.length <= 36 &&
        (!suspension || (mixingIndicator == null && !value.startsWith("-") && value.any { it in '1'..'9' } &&
            unit in setOf("mg", "g", "kg", "t", "мг", "г", "кг", "т"))) &&
        value.matches(Regex("-?(0|[1-9][0-9]*)([.,][0-9]+)?"))

    fun body(id: String): String {
        require(valid())
        val sample = JSONObject()
        if (mixingIndicator != null && method.isNotBlank()) sample.put("method", method)
        if (context.isNotBlank()) sample.put("context", context)
        return JSONObject().put("versionId", version).put("startAuthorizationId", authorization)
            .put("measurementId", id).put("parameter", parameter).put("unit", unit)
            .put("value", value.replace(',', '.')).put("sampleContext", sample)
            .put("measurementPurpose", if (suspension) "suspension_mass" else null)
            .put("mixingIndicator", mixingIndicator?.code)
            .put("occurredAt", Instant.now().toString()).toString()
    }
}

internal data class MeasurementView(
    val input: MeasurementInput, val confirmedAt: String? = null,
    val checking: Boolean = false, val rejections: List<String> = emptyList(),
    val units: Map<MixingIndicator, String> = emptyMap(), val target: String? = null,
)

private fun JSONObject.observation(): MeasurementInput {
    val body = JSONObject(getString("body"))
    return MeasurementInput(body.getString("versionId"), body.getString("startAuthorizationId"), getString("id"),
        body.getString("parameter"), body.getString("value"), body.getString("unit"),
        body.getJSONObject("sampleContext").optString("context"), body.getString("occurredAt"),
        if (body.has("mixingIndicator")) MixingIndicator.entries.single { it.code == body.getString("mixingIndicator") } else null,
        body.optString("measurementPurpose") == "suspension_mass", body.getJSONObject("sampleContext").optString("method"))
}

private fun rejectedHistory(saved: JSONObject, author: String, batch: MeasurementInput): List<String> {
    val history = saved.optJSONArray("rejected") ?: return emptyList()
    return buildList {
        for (i in history.length() - 1 downTo 0) {
            val record = history.getJSONObject(i)
            val item = record.observation()
            if (record.getString("authorId") != author || item.authorization != batch.authorization) continue
            if (item.version != batch.version) add("Исходная версия отклонённого измерения · ${item.version}")
            add(listOf(item.originalTime, item.mixingIndicator?.label, "${item.parameter} · ${item.value} ${item.unit}",
                item.context.takeIf { it.isNotBlank() }, record.getString("reason")).filterNotNull().joinToString("\n"))
        }
    }
}

internal suspend fun mixingMeasurement(
    wifi: WifiApi, vault: Vault, settings: ServerSettings, session: String, author: String,
    operationId: String, input: MeasurementInput?,
): MeasurementView {
    val address = "measurement:$operationId"
    val saved = vault.criticalStart(settings, author, address) ?: JSONObject()
    fun store() = vault.saveCriticalStart(settings, session, author, address, saved)
    val existing = saved.optJSONObject("pending")
    if (input != null) {
        check(input.pendingId == existing?.getString("id"))
        if (existing == null) {
            val key = UUID.randomUUID().toString()
            saved.put("pending", JSONObject().put("id", key).put("body", input.body(key)).put("checking", true))
            store()
        }
    }
    val pending = saved.optJSONObject("pending")
    val path = "/operations/$operationId/measurements"
    val batch = try {
        wifi.confirm(settings)
        wifi.request(settings.origin, path, token = session)
    } catch (failure: IOException) {
        if (input == null || pending == null || failure is javax.net.ssl.SSLException ||
            failure is ApiRejected && failure.status !in 500..599 && failure.status !in listOf(408, 429)) throw failure
        check(vault.session() == session)
        return MeasurementView(input.copy(pendingId = pending.getString("id"),
            originalTime = pending.observation().originalTime), checking = true)
    }
    check(vault.session() == session)
    check(batch.getString("operationId") == operationId && batch.getString("operationStatus") == "Операция не закрыта")
    val version = batch.optString("requirementsVersionId", batch.getString("versionId"))
    val authorization = batch.getString("startAuthorizationId")
    val blank = MeasurementInput(version, authorization)
    fun fresh(): MeasurementView {
        val units = batch.optJSONObject("indicatorUnits")
        val choices = MixingIndicator.entries.mapNotNull { indicator ->
            val unit = units?.opt(indicator.code) as? String
            if (unit.isNullOrBlank()) null else indicator to unit
        }.toMap()
        val target = batch.optJSONObject("viscosityTarget")?.let { "${it.getString("value")} ${it.getString("unit")}" }
        return MeasurementView(blank, rejections = rejectedHistory(saved, author, blank), units = choices, target = target)
    }
    if (pending == null) return fresh()
    val original = pending.observation()
    check(original.authorization == authorization && original.version in listOf(version, batch.getString("versionId")))
    if (input == null) return MeasurementView(original, checking = pending.optBoolean("checking"))
    check(input.version == original.version && input.authorization == authorization)
    if (pending.remove("checking") != null) store()
    val key = pending.getString("id")
    val body = pending.getString("body")
    check(vault.session() == session)
    val receipt = try {
        wifi.request(settings.origin, path, "POST", token = session, idempotencyKey = key, rawBody = body)
    } catch (failure: ApiRejected) {
        if ((failure.status == 400 && failure.code == "invalid_request") ||
            (failure.status == 409 && failure.code == "version_stale" && original.version != version)) {
            val history = saved.optJSONArray("rejected") ?: JSONArray()
            history.put(pending.put("authorId", author).put("status", "rejected").put("code", failure.code)
                .put("reason", failure.message.orEmpty().ifBlank { "Сервер отклонил измерение" }))
            saved.put("rejected", history)
            saved.remove("pending")
            store()
            return fresh()
        }
        throw failure
    }
    val occurredAt = checkNotNull(original.originalTime)
    check(receipt.getString("operationId") == operationId && receipt.getString("versionId") == original.version &&
        receipt.getString("startAuthorizationId") == authorization && receipt.getString("measurementId") == key &&
        receipt.getString("authorId") == author && receipt.getString("occurredAt") == occurredAt &&
        receipt.getString("eventId").isNotBlank() && receipt.getString("receivedAt").isNotBlank())
    check(vault.session() == session)
    saved.remove("pending")
    store()
    return MeasurementView(original, occurredAt)
}

@Composable
internal fun MeasurementControls(
    operationId: String, stage: String, blocked: Boolean = false, run: suspend (String, MeasurementInput?) -> MeasurementView,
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
    var choosing by remember(current.input.authorization) { mutableStateOf(false) }
    var freeUnit by remember(current.input.authorization) { mutableStateOf("") }
    val editable = !blocked && !busy && input.pendingId == null && current.confirmedAt == null
    AlertDialog(
        onDismissRequest = { if (!busy) view = null },
        title = { Text("Измерение · $stage") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                if (blocked) Text("Ошибка версии. Новое измерение запрещено.")
                Text("Версия измерения · ${input.version}")
                current.target?.let { Text("Новая цель вязкости · $it") }
                if (current.rejections.isNotEmpty()) {
                    Text("Отклонено сервером. Оригиналы сохранены.")
                    current.rejections.forEach { Text(it) }
                    return@Column
                }
                if (current.checking) {
                    Text("Данные сохранены. Нужна повторная проверка онлайн.")
                } else Text("Операция не закрыта")
                if (current.confirmedAt != null) {
                    Text("Измерение подтверждено сервером")
                    Text(current.confirmedAt)
                } else if (input.pendingId != null) {
                    if (!current.checking) Text("Нет квитанции. Повтор сохранит исходные данные и время.")
                    input.originalTime?.let { Text(it) }
                } else Text("Укажите параметр, число и единицу. Время фиксируется при отправке.")
                if (editable) {
                    OutlinedButton(onClick = { choosing = !choosing }) {
                        Text(if (input.suspension) "Масса суспензии" else input.mixingIndicator?.label ?: "Без привязки к показателю")
                    }
                    if (choosing) {
                        OutlinedButton(onClick = {
                            if (!input.suspension && input.mixingIndicator == null) freeUnit = input.unit
                            edit { copy(suspension = true, mixingIndicator = null, unit = "kg",
                                parameter = parameter.ifBlank { "Масса суспензии" }) }
                            choosing = false
                        }) { Text("Фактическая масса суспензии") }
                        current.units.forEach { (indicator, unit) ->
                            OutlinedButton(onClick = {
                                if (!input.suspension && input.mixingIndicator == null) freeUnit = input.unit
                                edit { copy(suspension = false, mixingIndicator = indicator, method = "", unit = unit) }
                                choosing = false
                            }) { Text("${indicator.label} · $unit") }
                        }
                        if (input.suspension || input.mixingIndicator != null) OutlinedButton(onClick = {
                            edit { copy(suspension = false, mixingIndicator = null, unit = freeUnit) }
                            choosing = false
                        }) { Text("Без привязки к показателю") }
                    }
                } else input.mixingIndicator?.let { Text(it.label) }
                if (input.suspension) Text("Масса суспензии больше нуля · мг, г, кг, т / mg, g, kg, t")
                OutlinedTextField(input.parameter, { text -> edit { copy(parameter = text) } },
                    enabled = editable, label = { Text("Параметр") })
                OutlinedTextField(input.value, { text -> edit { copy(value = text) } },
                    enabled = editable, label = { Text("Числовое значение") })
                OutlinedTextField(input.unit, { text -> edit { copy(unit = text) } },
                    enabled = editable && input.mixingIndicator == null, label = { Text("Единица") })
                if (input.mixingIndicator != null) OutlinedTextField(input.method, { text -> edit { copy(method = text) } },
                    enabled = editable, label = { Text("Метод измерения") })
                OutlinedTextField(input.context, { text -> edit { copy(context = text) } },
                    enabled = editable, label = { Text("Контекст пробы") })
            }
        },
        confirmButton = {
            if (!blocked && current.rejections.isNotEmpty()) {
                OutlinedButton(onClick = { view = current.copy(rejections = emptyList()) }) { Text("Новое измерение") }
            } else if (current.confirmedAt == null && (!blocked || input.pendingId != null)) OutlinedButton(enabled = !busy && input.valid(), onClick = {
                view?.input?.takeIf { it.valid() }?.let { submit(it) }
            }) {
                Text(when {
                    current.checking -> "Проверить и отправить"
                    input.pendingId == null -> "Отправить измерение"
                    else -> "Повторить измерение"
                })
            }
        },
        dismissButton = { OutlinedButton(enabled = !busy, onClick = { view = null }) { Text("Закрыть") } },
    )
}
