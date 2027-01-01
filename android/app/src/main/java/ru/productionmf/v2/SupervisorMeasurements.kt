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

private val indicatorNames = MixingIndicator.entries.associate { it.code to it.label }

private fun indicatorName(code: String) = indicatorNames[code] ?: throw JSONException("Неизвестный показатель")

private fun observation(row: JSONObject) =
    "${row.getString("parameter")} — ${row.getString("value")} ${row.getString("unit")}\n" +
        "Автор ${row.getString("authorId")} · ${row.getString("occurredAt")}" +
        (row.opt("versionId") as? String)?.let { "\nВерсия замера · $it" }.orEmpty()

private const val unknownReview = "Сводка проверки недоступна."

internal fun reviewGapText(gaps: List<Any?>?): String {
    if (gaps == null || gaps.distinct().size != gaps.size) return unknownReview
    if (gaps.isEmpty()) return "По данным сервера нет пропусков только в трёх группах: показатели, масса суспензии и подтверждения остатков. Это не разрешает закрытие."
    if (gaps.count { it != "mixing_indicators" && it != "suspension_mass" } > 1) return unknownReview
    val lines = gaps.map {
        when (it) {
            "mixing_indicators" -> "Не хватает обязательных замеров."
            "suspension_mass" -> "Нет замера массы суспензии."
            "no_consumption" -> "Нет проведённого расхода."
            "ambiguous_consumption" -> "Не удалось однозначно определить последний расход."
            "remaining_confirmations" -> "Подтверждены не все остатки."
            else -> return unknownReview
        }
    }
    return lines.joinToString("\n")
}

internal fun consumptionFactText(value: Any?) = when (value as? Boolean) {
    true -> "По одному или нескольким компонентам нет записи о расходе."
    false -> "По каждому компоненту есть запись о расходе. Она может быть частичной."
    null -> "Наличие записей о расходе по компонентам неизвестно."
}

private val journalId = Regex("[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}")

private fun consumptionDetails(data: JSONObject, gaps: List<Any?>?) = buildList<String> {
    val review = data.optJSONObject("consumptionReview")
    val missing = data.opt("hasMissingConsumptionFact") as? Boolean
    val items = review?.optJSONArray("missingConsumptionItemIds")?.let { List(it.length(), it::opt) }
        ?.takeIf { ids ->
            ids.all { it is String && journalId.matches(it) } && ids.distinct().size == ids.size &&
                ids.isNotEmpty() == missing
        }
    val inconsistent = (items == null && data.has("consumptionReview")) ||
        (missing == false && gaps?.contains("no_consumption") == true)
    add(consumptionFactText(if (inconsistent) null else missing))
    if (items == null) add("Список пропусков недоступен.")
    else items.forEach { add("Нет расхода по компоненту $it") }

    val draws = review?.optJSONArray("latestDraws")?.let { array ->
        List(array.length()) { index ->
            val row = array.optJSONObject(index) ?: return@let null
            val id = row.opt("consumptionEventId") as? String ?: return@let null
            if (!journalId.matches(id)) return@let null
            val confirmed = row.opt("remainingConfirmed") as? Boolean ?: return@let null
            id to confirmed
        }
    }?.takeIf { rows ->
        rows.isNotEmpty() && rows.distinctBy { it.first }.size == rows.size &&
            gaps != null && "no_consumption" !in gaps && "ambiguous_consumption" !in gaps &&
            rows.any { !it.second } == ("remaining_confirmations" in gaps)
    }
    add("Остатки по последним расходам")
    if (draws == null) add("Нет сведений по отдельным расходам.")
    else draws.forEach { (id, confirmed) ->
        val status = if (confirmed) "Остаток подтверждён" else "Остаток не подтверждён"
        add("$status · расход $id")
    }

    val submitted = data.optJSONObject("submissionReview")
    add("Сверка с переданным замесом")
    add(when (submitted?.opt("matchesSubmittedReadings") as? Boolean) {
        true -> "Замеры совпадают."
        false -> "Замеры изменились."
        null -> "Нет сведений о сверке замеров."
    })
    val comparison = submitted?.opt("matchesSubmittedDraws")
    add(when {
        comparison === JSONObject.NULL -> "Нельзя однозначно сравнить расход."
        draws != null && comparison == true -> "Расход совпадает."
        draws != null && comparison == false -> "Расход изменился после передачи."
        else -> "Нет сведений о сверке расхода."
    })
}

private data class Journal(val status: String, val review: String, val consumption: List<String>, val summary: List<String>, val history: List<String>)

private fun journal(data: JSONObject, operation: String, version: String): Journal {
    check(data.getString("operationId") == operation && data.getString("versionId") == version &&
        data.getString("operationStatus") in listOf("Операция не закрыта", "Операция закрыта"))
    val rows = data.getJSONArray("measurements").objects()
    val latest = data.optJSONObject("latestMeasurementIds")
    val missing = data.optJSONArray("missingMixingIndicators")
    val summary = buildList {
        data.optString("requirementsVersionId").takeIf { it.isNotBlank() && it != version }?.let {
            add("Запуск · $version\nДействуют требования · $it")
        }
        for (row in data.optJSONArray("submissionConflicts")?.objects().orEmpty()) {
            add("Конфликт передачи версии ${row.getString("versionId")} · закрытие замеса заблокировано")
            add("Автор ${row.getString("authorId")} · ${row.getString("receivedAt")} · ${row.getString("eventId")}")
        }
        data.optJSONObject("latestSubmission")?.let {
            add("Передача №${it.getInt("revision")} · ${it.getString("receivedAt")} · Автор ${it.getString("authorId")} · ${it.getString("eventId")}")
            add(if (it.opt("stale") == false) "Передача актуальна на момент чтения."
                else "Проверка устарела. Оператор должен повторно передать весь замес.")
        }
        rows.find { it.optString("measurementPurpose") == "suspension_mass" &&
            it.getString("measurementId") == data.optString("suspensionMassMeasurementId") }?.let {
            add("Фактическая масса суспензии · " + observation(it))
            data.optJSONObject("balance")?.let { balance ->
                add("Закладки ${balance.getString("chargedMg")} мг · Масса минус закладки ${balance.getString("differenceMg")} мг")
            } ?: add("Сверка массы недоступна.")
        }
        for (output in data.optJSONArray("tolerances")?.objects().orEmpty()) {
            add(output.getString("mixType") + " · Допуск " + output.optString("toleranceText", "не задан, решает мастер"))
        }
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
            if (row.optString("measurementPurpose") == "suspension_mass") appendLine("Масса суспензии")
            else appendLine(if (row.has("mixingIndicator")) indicatorName(row.getString("mixingIndicator")) else "Без привязки к показателю")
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
    val gaps = data.optJSONArray("reviewGaps")?.let { List(it.length(), it::get) }
    val mass = data.opt("suspensionMassMeasurementId") as? String
    // Reject contradictions in the response. Never derive gaps from local observations.
    val review = gaps?.takeIf {
        val missingCodes = missing?.let { codes -> List(codes.length(), codes::get) }.orEmpty()
        latest != null && missing != null &&
            ("mixing_indicators" in it) == (missing.length() > 0) &&
            latest.length() + missingCodes.size == indicatorNames.size &&
            (latest.keys().asSequence().toSet() + missingCodes) == indicatorNames.keys &&
            if ("suspension_mass" in it) !data.has("suspensionMassMeasurementId")
            else !mass.isNullOrBlank() && rows.any { row ->
                row.optString("measurementId") == mass && row.optString("measurementPurpose") == "suspension_mass"
            }
    }
    return Journal(data.getString("operationStatus"), reviewGapText(review), consumptionDetails(data, gaps), summary, history)
}

internal enum class JournalSection(val path: String) {
    Close("close-review"), Measurements("measurements"), Preparations("mixing-preparations")
}

@Composable
internal fun SupervisorMeasurements(
    operation: String, version: String, stage: String,
    close: (@Composable (JSONObject, () -> Unit) -> Unit)? = null,
    readPreparations: (suspend (String) -> JSONObject)? = null,
    read: suspend (String) -> JSONObject,
) {
    var attempt by remember(operation, version) { mutableStateOf(0) }
    OutlinedButton(onClick = { attempt++ }) { Text("Журнал замеса · $stage") }
    if (attempt == 0) return
    var result by remember(attempt) { mutableStateOf<Journal?>(null) }
    var source by remember(attempt) { mutableStateOf<JSONObject?>(null) }
    var message by remember(attempt) { mutableStateOf("Загрузка измерений…") }
    LaunchedEffect(attempt) {
        try {
            val data = read(operation)
            currentCoroutineContext().ensureActive()
            result = journal(data, operation, version)
            source = data
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: ApiRejected) {
            message = if (failure.code == "late_mixing_submission") failure.message.orEmpty()
                else "Замес ещё не начат или недоступен."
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
                    Text(data.status, style = MaterialTheme.typography.titleMedium)
                    Text("Проверка на момент запроса", style = MaterialTheme.typography.titleMedium)
                    Text(data.review)
                    HorizontalDivider()
                    Text("Расход по компонентам", style = MaterialTheme.typography.titleMedium)
                    data.consumption.forEach { Text(it) }
                    HorizontalDivider()
                    Text("Последние замеры на момент запроса")
                    data.summary.forEach { Text(it) }
                    HorizontalDivider()
                    if (close != null && data.status == "Операция не закрыта") {
                        close(checkNotNull(source)) { attempt = 0 }
                    }
                    Text("История измерений", style = MaterialTheme.typography.titleMedium)
                    if (data.history.isEmpty()) Text("Подтверждённых измерений пока нет.")
                    data.history.forEach { Text(it); HorizontalDivider() }
                    if (readPreparations != null) PreparationJournal(operation, checkNotNull(source).optString("requirementsVersionId", version), readPreparations)
                }
            }
        },
        confirmButton = { OutlinedButton(onClick = { attempt++ }) { Text("Обновить измерения") } },
        dismissButton = { OutlinedButton(onClick = { attempt = 0 }) { Text("Скрыть журнал") } })
}
