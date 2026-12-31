package ru.productionmf.v2

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.LocalDate
import java.util.UUID

internal fun interface QualityRequest {
    fun uploads(caseId: String): OriginalUploads = error("Нет доступа к локальным оригиналам")
    suspend fun request(path: String, body: JSONObject?, key: String?, method: String): JSONObject
    suspend operator fun invoke(path: String, body: JSONObject? = null, key: String? = null) =
        request(path, body, key, if (body == null) "GET" else "POST")
}
private const val basePath = "/incoming-quality"
private val qualityStates = mapOf("review" to "Требуется разбор", "pending" to "Ожидает акта",
    "awaiting_decision" to "Ожидает заключения по повторному контролю",
    "positive" to "Годна по входному контролю", "negative" to "Отрицательное заключение", "not_required" to "Акт не требуется")
private val conformity = mapOf("conforms" to "Соответствует", "does_not_conform" to "Не соответствует",
    "not_evaluated" to "Не оценено")

internal fun qualityReasonLabel(reason: String) = when (reason) {
    "expired" -> "Срок годности истёк"
    "incoming_negative" -> "Отрицательное заключение ОТК"
    "incoming_pending" -> "Ожидает акта входного ОТК"
    "incoming_time_review" -> "ОТК уточняет время поступления"
    "incoming_legacy_review" -> "ОТК уточняет ранее установленную блокировку"
    "output_damage" -> "Выпуск изолирован из-за повреждения"
    "isolation" -> "Партия изолирована"
    else -> "Выдача заблокирована"
}

@Composable
internal fun IncomingQualityScreen(
    qa: Boolean, items: List<CatalogItem>, positions: List<JSONObject>, busy: Boolean, run: (suspend (QualityRequest) -> Unit) -> Unit,
) {
    var queue by remember { mutableStateOf(emptyList<JSONObject>()) }
    var selectedLot by remember { mutableStateOf<JSONObject?>(null) }
    var selectedCase by remember { mutableStateOf<JSONObject?>(null) }
    var item by remember { mutableStateOf<CatalogItem?>(null) }
    var versions by remember { mutableStateOf(emptyList<JSONObject>()) }
    var notice by remember { mutableStateOf("") }
    val keys = remember { mutableMapOf<String, Pair<String, String>>() }
    val lots = positions.distinctBy { it.getString("lotId") }
    val lotCaption: (JSONObject) -> String = { it.getString("sku") + " · " + it.getString("lotNumber") }

    suspend fun load(api: QualityRequest, lot: JSONObject? = selectedLot) {
        val filter = lot?.let { "?lotId=" + it.getString("lotId") }.orEmpty()
        queue = api("$basePath/cases$filter", null, null).getJSONArray("cases").objects()
    }

    fun write(path: String, body: JSONObject, message: String, then: suspend (QualityRequest) -> Unit) = run { api ->
        val payload = body.toString()
        val key = keys[path]?.takeIf { it.first == payload }?.second ?: UUID.randomUUID().toString()
        keys[path] = payload to key
        api(path, body, key)
        keys.remove(path)
        notice = message
        then(api)
    }

    LaunchedEffect(Unit) { run { load(it) } }
    Text("Входной контроль", style = MaterialTheme.typography.titleLarge)
    InventoryChoice("Выберите партию", selectedLot, lots, busy, lotCaption) {
        selectedLot = it
        selectedCase = null
        run { api -> load(api, it) }
    }
    TextButton(enabled = !busy && selectedLot != null, onClick = {
        selectedLot = null
        selectedCase = null
        run { load(it, null) }
    }) { Text("К очереди контроля") }
    OutlinedButton(enabled = !busy, onClick = { run { load(it) } }) { Text("Обновить очередь") }
    if (queue.isEmpty()) Text("Записей для входного контроля нет")
    queue.forEach { row ->
        Text("${lotCaption(row)} · ${qualityStates[row.getString("state")].orEmpty()}")
        TextButton(enabled = !busy, onClick = { run { api ->
            selectedCase = api("$basePath/cases/${row.getString("caseId")}", null, null)
            if (qa && row.getString("kind") == "legacy") {
                item = items.find { it.itemId == row.getString("itemId") }
                versions = api("$basePath/items/${row.getString("itemId")}/versions", null, null).getJSONArray("versions").objects()
            }
        } }) { Text("Открыть") }
    }
    if (notice.isNotBlank()) Text(notice)
    selectedCase?.let { current ->
        val path = "$basePath/cases/${current.getString("caseId")}"
        key(path, current.getString("state"), current.getInt("attempt")) {
            var files by remember { mutableStateOf(emptyList<JSONObject>()) }
            OriginalControls(current.getString("caseId"), qa, busy, run) { files = it }
            CaseEditor(current, qa, if (item?.itemId == current.getString("itemId")) versions else emptyList(),
                files, busy, lotCaption(current)) { route, body ->
                write("$path/$route", body, if (route == "review") "Разбор сохранён" else "Акт сохранён") { api ->
                    selectedCase = api(path, null, null)
                    load(api)
                }
            }
        }
    }

    if (!qa) return
    HorizontalDivider()
    Text("Перечень входного контроля", style = MaterialTheme.typography.titleMedium)
    fun loadVersions(next: CatalogItem?) {
        item = next
        versions = emptyList()
        if (next != null) run { api ->
            versions = api("$basePath/items/${next.itemId}/versions", null, null).getJSONArray("versions").objects()
        }
    }
    InventoryChoice("Выберите материал", item, items.filter { it.kind in setOf("raw", "material") }, busy, { "${it.sku} · ${it.name}" }) {
        loadVersions(it)
    }
    item?.let { selected ->
        val path = "$basePath/items/${selected.itemId}/versions"
        key(selected.itemId, versions.firstOrNull()?.getInt("revision")) {
            VersionEditor(versions, busy) { body -> write(path, body, "Версия опубликована") { api ->
                versions = api(path, null, null).getJSONArray("versions").objects()
                load(api)
            } }
        }
    }
    selectedLot?.let { lot ->
        HorizontalDivider()
        Text("Назначить контроль поступившей партии", style = MaterialTheme.typography.titleMedium)
        if (item?.itemId != lot.getString("itemId")) {
            TextButton(enabled = !busy, onClick = { loadVersions(items.find { it.itemId == lot.getString("itemId") }) }) {
                Text("Открыть версии требований партии")
            }
        } else key(lot.getString("lotId")) {
            var version by remember { mutableStateOf<JSONObject?>(null) }
            var reason by remember { mutableStateOf("") }
            InventoryChoice("Выберите версию", version, versions.filter { it.getBoolean("required") }, busy,
                { "Версия " + it.getInt("revision") }) { version = it }
            QualityInput("Основание", reason, busy) { reason = it }
            Button(enabled = !busy && version != null && reason.isNotBlank(), onClick = {
                write("$basePath/lots/${lot.getString("lotId")}/assign",
                    JSONObject().put("versionId", version!!.getString("versionId")).put("reason", reason.trim()),
                    "Контроль назначен") { api -> load(api) }
            }) { Text("Назначить контроль") }
        }
    }
}

private data class CriterionForm(val field: String = "", val unit: String = "", val criterion: String = "", val method: String = "") {
    fun complete() = listOf(field, unit, criterion, method).all(String::isNotBlank)
    fun json() = JSONObject().put("field", field.trim()).put("unit", unit.trim()).put("criterion", criterion.trim()).put("method", method.trim())
}

@Composable
private fun VersionEditor(versions: List<JSONObject>, busy: Boolean, save: (JSONObject) -> Unit) {
    val latest = versions.firstOrNull()
    val included = latest?.getBoolean("required") == true
    var required by remember { mutableStateOf(true) }
    var reason by remember { mutableStateOf("") }
    var program by remember { mutableStateOf(if (included) latest!!.getString("program") else "") }
    var fields by remember { mutableStateOf(if (included) latest!!.getJSONArray("criteria").objects().map {
        CriterionForm(it.getString("field"), it.getString("unit"), it.getString("criterion"), it.getString("method"))
    } else listOf(CriterionForm())) }
    Text(if (included) "В перечне · версия ${latest!!.getInt("revision")}" else "Вне перечня")
    if (included) InventoryChoice("Действие", required, listOf(true, false), busy,
        { if (it) "Опубликовать требования" else "Исключить материал" }) { required = it }
    if (required) {
        QualityInput("Утверждённая программа контроля", program, busy) { program = it }
        fields.forEachIndexed { index, field ->
            Text("Характеристика ${index + 1}")
            fun edit(value: CriterionForm) { fields = fields.toMutableList().also { it[index] = value } }
            QualityInput("Поле", field.field, busy) { edit(field.copy(field = it)) }
            QualityInput("Единица", field.unit, busy) { edit(field.copy(unit = it)) }
            QualityInput("Критерий или ссылка", field.criterion, busy) { edit(field.copy(criterion = it)) }
            QualityInput("Ссылка на методику", field.method, busy) { edit(field.copy(method = it)) }
            if (fields.size > 1) TextButton(enabled = !busy, onClick = {
                fields = fields.toMutableList().also { it.removeAt(index) }
            }) { Text("Убрать поле") }
        }
        if (fields.size < 40) TextButton(enabled = !busy, onClick = { fields = fields + CriterionForm() }) { Text("Добавить поле") }
    }
    QualityInput("Основание изменения", reason, busy) { reason = it }
    Button(enabled = !busy && reason.isNotBlank() && (!required || program.isNotBlank() && fields.all { it.complete() }), onClick = {
        save(JSONObject().put("baseRevision", latest?.getInt("revision") ?: 0).put("required", required)
            .put("criteria", JSONArray(if (required) fields.map(CriterionForm::json) else emptyList<JSONObject>()))
            .put("program", program.trim().takeIf { required }).put("reason", reason.trim()))
    }) { Text("Опубликовать версию") }
    versions.forEach { version ->
        Text("Версия ${version.getInt("revision")} · ${version.getString("effectiveAt")} · ${version.getString("authorId")}")
        Text(version.getString("reason"))
        if (version.getBoolean("required")) {
            Text(version.getString("program"))
            version.getJSONArray("criteria").objects().forEach {
                Text(listOf("field", "unit", "criterion", "method").joinToString(" · ") { field -> it.getString(field) })
            }
        }
    }
}

@Composable
private fun CaseEditor(row: JSONObject, qa: Boolean, versions: List<JSONObject>, files: List<JSONObject>,
    busy: Boolean, title: String, save: (String, JSONObject) -> Unit,
) {
    val state = row.getString("state")
    Text(title, style = MaterialTheme.typography.titleMedium)
    Text(qualityStates[state].orEmpty())
    if (!row.isNull("versionId")) Text("Версия ${row.getInt("revision")} · ${row.getString("program")}")
    if (!row.isNull("reviewReason")) Text("Разбор ОТК · ${row.getString("reviewReason")}")
    if (state == "review" && qa) {
        var confirmedAt by remember { mutableStateOf("") }
        var reason by remember { mutableStateOf("") }
        var version by remember { mutableStateOf<JSONObject?>(null) }
        val legacy = row.getString("kind") == "legacy"
        val confirmed = runCatching { Instant.parse(confirmedAt.trim()) }.getOrNull()
        if (!row.isNull("reportedArrivedAt")) Text("Заявлено · ${row.getString("reportedArrivedAt")}")
        if (legacy) InventoryChoice("Версия для старой блокировки", version, versions.filter { it.getBoolean("required") },
            busy, { "Версия " + it.getInt("revision") }) { version = it }
        else QualityInput("Подтверждённое время (UTC)", confirmedAt, busy) { confirmedAt = it }
        QualityInput("Основание и подтверждающие сведения", reason, busy) { reason = it }
        Button(enabled = !busy && reason.isNotBlank() && (if (legacy) version != null else confirmed != null), onClick = {
            save("review", JSONObject().put("reason", reason.trim()).apply {
                if (legacy) put("legacyVersionId", version!!.getString("versionId"))
                else put("confirmedArrivedAt", confirmed.toString())
            })
        }) { Text("Сохранить разбор") }
    }
    if (qa && state in setOf("negative", "pending")) {
        ReportEditor(row, state == "negative", files, busy) { save("reports", it) }
    }
    val history = row.getJSONArray("reports").objects()
    if (state == "awaiting_decision") {
        var conclusion by remember { mutableStateOf<String?>(null) }
        var reason by remember { mutableStateOf("") }
        InventoryChoice("Заключение по повторному контролю", conclusion, listOf("positive", "negative"), busy,
            { if (it == "positive") "Положительное" else "Отрицательное" }) { conclusion = it }
        QualityInput("Обоснование", reason, busy) { reason = it }
        Button(enabled = !busy && conclusion != null && reason.isNotBlank(), onClick = {
            save("reports/${history.last().getString("reportId")}/decision",
                JSONObject().put("conclusion", conclusion).put("reason", reason.trim()))
        }) { Text("Сохранить заключение") }
    }
    history.forEach { report ->
        val disposition = if (report.isNull("conclusion")) "awaiting_decision" else report.getString("conclusion")
        Text("${report.getString("number")} · ${report.getString("inspectedOn")} · ${qualityStates[disposition]}")
        val reason = if (report.isNull("reason")) report.getString("observationNote") else report.getString("reason")
        Text("$reason · Автор ${report.getString("authorId")}")
        Text("Версия ${report.getString("versionId")} · ${report.getString("program")}")
        val originals = report.getJSONArray("fileIds")
        if (originals.length() > 0) {
            Text((0 until originals.length()).joinToString(", ") { index ->
                val id = originals.getString(index)
                files.find { it.getString("fileId") == id }?.getString("name") ?: id
            })
        }
        val results = report.getJSONArray("results").objects().associateBy { it.getString("field") }
        report.getJSONArray("observations").objects().forEach {
            val field = it.getString("field")
            Text("$field · ${it.optString("value", "Нет значения")} · ${conformity[results[field]?.getString("result")]}")
        }
    }
}

@Composable
private fun ReportEditor(row: JSONObject, repeat: Boolean, files: List<JSONObject>, busy: Boolean, save: (JSONObject) -> Unit) {
    val criteria = row.getJSONArray("criteria").objects()
    var number by remember { mutableStateOf("") }
    var date by remember { mutableStateOf(LocalDate.now().toString()) }
    var time by remember { mutableStateOf(Instant.now().toString()) }
    var program by remember { mutableStateOf("") }
    var reason by remember { mutableStateOf("") }
    var conclusion by remember { mutableStateOf<String?>(null) }
    var observations by remember { mutableStateOf(emptyMap<String, String>()) }
    var results by remember { mutableStateOf(emptyMap<String, String>()) }
    var fileIds by remember { mutableStateOf(emptySet<String>()) }
    val observedAt = runCatching { Instant.parse(time.trim()) }.getOrNull()
    val inspectedOn = runCatching { LocalDate.parse(date.trim()) }.getOrNull()
    Text(if (repeat) "Повторный контроль" else "Новый акт")
    QualityInput("Номер акта", number, busy) { number = it }
    QualityInput("Дата акта (ГГГГ-ММ-ДД)", date, busy) { date = it }
    QualityInput("Время измерений (UTC)", time, busy) { time = it }
    if (repeat) QualityInput("Утверждённая программа повторного контроля", program, busy) { program = it }
    criteria.forEach {
        val field = it.getString("field")
        Text("$field · ${it.getString("unit")}")
        Text("${it.getString("criterion")} · ${it.getString("method")}")
        QualityInput("Первичное значение", observations[field].orEmpty(), busy) { value -> observations = observations + (field to value) }
        InventoryChoice("Соответствие", results[field], conformity.keys.toList(), busy, { result -> conformity.getValue(result) }) { result ->
            results = results + (field to result)
        }
    }
    files.forEach { file ->
        val id = file.getString("fileId")
        TextButton(enabled = !busy, onClick = { fileIds = if (id in fileIds) fileIds - id else fileIds + id }) {
            Text((if (id in fileIds) "Приложен · " else "Приложить · ") + file.getString("name"))
        }
    }
    val dispositions = if (repeat) listOf("positive", "negative", "pending_decision") else listOf("positive", "negative")
    InventoryChoice("Заключение", conclusion, dispositions, busy,
        { when (it) {
            "positive" -> "Положительное"
            "negative" -> "Отрицательное"
            else -> "Передать на заключение"
        } }) { conclusion = it }
    QualityInput("Обоснование", reason, busy) { reason = it }
    Button(enabled = !busy && number.isNotBlank() && observedAt != null && inspectedOn != null && conclusion != null &&
        reason.isNotBlank() && (!repeat || program.isNotBlank()) && results.size == criteria.size &&
        (conclusion != "positive" || results.values.all { it == "conforms" } &&
            criteria.all { !observations[it.getString("field")].isNullOrBlank() }), onClick = {
        save(JSONObject().put("number", number.trim()).put("inspectedOn", inspectedOn.toString())
            .put("expectedAttempt", row.getInt("attempt")).put("repeatProgram", program.trim().takeIf { repeat })
            .put("conclusion", conclusion).put("reason", reason.trim()).put("fileIds", JSONArray(fileIds.toList()))
            .put("observations", JSONArray(criteria.map {
                val field = it.getString("field")
                JSONObject().put("field", field).put("value", observations[field]?.trim()?.takeIf(String::isNotEmpty))
                    .put("observedAt", observedAt.toString())
            }))
            .put("results", JSONArray(criteria.map {
                val field = it.getString("field")
                JSONObject().put("field", field).put("result", results.getValue(field))
            })))
    }) { Text("Оформить акт") }
}

@Composable
private fun QualityInput(label: String, value: String, busy: Boolean, change: (String) -> Unit) {
    OutlinedTextField(value, change, enabled = !busy, label = { Text(label) }, modifier = Modifier.fillMaxWidth())
}
