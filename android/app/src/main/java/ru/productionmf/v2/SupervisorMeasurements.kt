package ru.productionmf.v2

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.ui.Modifier
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException

private fun indicatorName(code: String) = when (code) {
    "viscosity" -> "Вязкость"
    "density" -> "Плотность"
    "grind_fineness" -> "Тонкость помола"
    "dry_solids_fraction" -> "Доля сухого остатка"
    else -> throw JSONException("Неизвестный показатель")
}

private fun observation(row: JSONObject) =
    "${row.getString("parameter")} — ${row.getString("value")} ${row.getString("unit")}\n" +
        "Автор ${row.getString("authorId")} · ${row.getString("occurredAt")}"

private data class Journal(val summary: List<String>, val history: List<String>)

private fun journal(data: JSONObject, operation: String, version: String): Journal {
    check(data.getString("operationId") == operation && data.getString("versionId") == version &&
        data.getString("operationStatus") == "Операция не закрыта")
    val rows = data.getJSONArray("measurements").objects()
    val latest = data.optJSONObject("latestMeasurementIds")
    val missing = data.optJSONArray("missingMixingIndicators")
    val summary = buildList {
        if (latest == null || missing == null || (latest.length() == 0 && missing.length() == 0)) {
            add("Сводка по показателям недоступна.")
        } else {
            for (code in latest.keys()) {
                val id = latest.getString(code)
                val row = checkNotNull(rows.find { it.getString("measurementId") == id && it.optString("mixingIndicator") == code })
                add(indicatorName(code) + " · " + observation(row))
            }
            if (missing.length() > 0) add("Нет подтверждённого замера по коду · " +
                (0 until missing.length()).joinToString { indicatorName(missing.getString(it)) })
        }
    }
    val history = rows.map { row ->
        buildString {
            appendLine(if (row.has("mixingIndicator")) indicatorName(row.getString("mixingIndicator")) else "Без привязки к показателю")
            append(observation(row))
            if (!row.isNull("lotId")) append("\nИсходная партия ${row.getString("lotId")}")
            val context = row.getJSONObject("sampleContext")
            for (name in context.keys()) append("\n$name · ${context.getString(name)}")
            for (change in row.optJSONArray("corrections")?.objects().orEmpty()) {
                append("\nИсправление ${change.getString("oldValue")} → ${change.getString("newValue")} ${row.getString("unit")}")
                append("\n${change.getString("reason")} · Автор ${change.getString("authorId")} · ${change.getString("occurredAt")}")
            }
        }
    }
    return Journal(summary, history)
}

@Composable
internal fun SupervisorMeasurements(operation: String, version: String, stage: String, read: suspend (String) -> JSONObject) {
    var attempt by remember(operation, version) { mutableStateOf(0) }
    OutlinedButton(onClick = { attempt++ }) { Text("Журнал замеса · $stage") }
    if (attempt == 0) return
    var result by remember(attempt) { mutableStateOf<Journal?>(null) }
    var message by remember(attempt) { mutableStateOf("Загрузка измерений…") }
    LaunchedEffect(attempt) {
        try {
            val data = read(operation)
            currentCoroutineContext().ensureActive()
            result = journal(data, operation, version)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: ApiRejected) {
            message = "Замес ещё не начат или недоступен."
        } catch (_: ServerScopeChanged) {
            message = "Серверная среда изменилась."
        } catch (_: IOException) {
            message = "Не удалось получить измерения по Wi-Fi."
        } catch (_: JSONException) {
            message = "Не удалось прочитать журнал замеса."
        } catch (_: IllegalStateException) {
            message = "Проверьте операцию и версию ПЗ."
        }
    }
    AlertDialog(onDismissRequest = { attempt = 0 }, title = { Text(stage) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                val data = result
                if (data == null) Text(message) else {
                    Text("Операция не закрыта", style = MaterialTheme.typography.titleMedium)
                    Text("Последние замеры на момент запроса")
                    data.summary.forEach { Text(it) }
                    HorizontalDivider()
                    Text("История измерений", style = MaterialTheme.typography.titleMedium)
                    if (data.history.isEmpty()) Text("Подтверждённых измерений пока нет.")
                    data.history.forEach { Text(it); HorizontalDivider() }
                }
            }
        },
        confirmButton = { OutlinedButton(onClick = { attempt++ }) { Text("Обновить измерения") } },
        dismissButton = { OutlinedButton(onClick = { attempt = 0 }) { Text("Скрыть журнал") } })
}
