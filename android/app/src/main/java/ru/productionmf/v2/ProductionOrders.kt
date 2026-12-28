package ru.productionmf.v2

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

internal const val ordersPath = "/production-orders"

private val statusLabels = mapOf("submitted" to "На рассмотрении", "returned" to "На доработке", "approved" to "Утверждено")
private val decisions = mapOf(
    "submit" to "Направлено", "approve" to "Утверждено технологом", "force_approve" to "Форсировано",
    "return" to "Возвращено", "resubmit" to "Направлено повторно",
    "continue_after_withdrawal" to "Разрешено продолжение", "pause_after_withdrawal" to "Приостановлено",
)
private val resultKinds = mapOf("intermediate" to "Полуфабрикат", "finished" to "Готовое изделие")
private val priorities = mapOf("low" to "Низкий", "normal" to "Обычный", "high" to "Высокий")
private val comparisons = mapOf("min" to "Не меньше", "max" to "Не больше", "equal" to "Равно")
private fun selectionLabel(row: JSONObject) =
    "Суспензия · ${row.optString("quantity")} ${row.optString("unit")} · ${row.optString("positionId")}"

internal fun interface OrderRequest {
    fun send(path: String, body: JSONObject?, key: String?, received: (JSONObject) -> Unit)
}

private data class Attempt(val fingerprint: String, val key: String = UUID.randomUUID().toString())

private fun revised(original: JSONObject, field: String, value: Any?) = JSONObject(original.toString()).put(field, value)
private fun JSONObject.parts(field: String) = optJSONObject(field) ?: JSONObject()
private fun JSONObject.rows(field: String) = optJSONArray(field)?.objects().orEmpty()

@Composable
private fun PlanChoice(label: String, value: String, choices: Map<String, String>, enabled: Boolean, change: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        OutlinedButton(enabled = enabled, onClick = { open = true }) { Text("$label: ${choices[value] ?: "Выберите"}") }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            DropdownMenuItem(text = { Text("Очистить") }, onClick = { open = false; change("") })
            for ((id, title) in choices) {
                DropdownMenuItem(text = { Text(title) }, onClick = { open = false; change(id) })
            }
        }
    }
}

@Composable
private fun PlanText(value: String, label: String, enabled: Boolean, change: (String) -> Unit) {
    OutlinedTextField(value, change, label = { Text(label) }, enabled = enabled, modifier = Modifier.fillMaxWidth())
}

private data class PlanField(val name: String, val label: String, val kind: String = "text")
private val stageFields = listOf(PlanField("stage", "Стадия"), PlanField("requirements", "Требования к стадии"),
    PlanField("critical", "Критическая стадия", "boolean"))
private val targetsFields = listOf(PlanField("field", "Показатель"), PlanField("value", "Значение", "decimal"), PlanField("unit", "Единица"))
private val criteriaFields = targetsFields + listOf(PlanField("comparison", "Правило сравнения", "comparison"), PlanField("method", "Метод проверки"))
private val batchesFields = listOf(PlanField("mixType", "Вид замеса из требований"),
    PlanField("count", "Число замесов", "count"), PlanField("mass", "Масса одного замеса", "decimal"),
    PlanField("unit", "Единица массы"))
private val needsFields = listOf(PlanField("itemId", "Полуфабрикат", "item"), PlanField("quantity", "Недостающее количество", "decimal"),
    PlanField("unit", "Единица учёта"))

@Composable
private fun PlanRows(title: String, rows: List<JSONObject>, fields: List<PlanField>, choices: Map<String, String>, enabled: Boolean,
                     maximum: Int, change: (JSONArray) -> Unit) {
    Text(title, style = MaterialTheme.typography.titleMedium)
    rows.forEachIndexed { index, row ->
        fun edit(field: String, value: Any?) = change(JSONArray(rows.mapIndexed { i, previous ->
            if (i != index) previous else revised(previous, field, value).apply {
                if (field == "itemId" && value != previous.opt("itemId")) remove("preparationRequired")
            }
        }))
        for (field in fields) {
            when (field.kind) {
                "item", "comparison" -> PlanChoice(field.label, row.optString(field.name),
                    if (field.kind == "item") choices else comparisons, enabled) { edit(field.name, it.ifBlank { null }) }
                "boolean" -> PlanChoice(field.label, row.optString(field.name), mapOf("true" to "Да", "false" to "Нет"), enabled) {
                    edit(field.name, it.takeIf(String::isNotBlank)?.toBooleanStrict())
                }
                else -> PlanText(row.optString(field.name), field.label, enabled) { next ->
                    if (field.kind == "count") {
                        val count = next.toIntOrNull()
                        if (next.isEmpty() || count != null) edit(field.name, count)
                    } else edit(field.name, next.ifBlank { null }?.let { if (field.kind == "decimal") it.replace(',', '.') else it })
                }
            }
        }
        TextButton(enabled = enabled, onClick = { change(JSONArray(rows.filterIndexed { i, _ -> i != index })) }) { Text("Убрать строку") }
    }
    if (rows.size < maximum) {
        TextButton(enabled = enabled, onClick = {
            val empty = JSONObject()
            if (fields.any { it.name == "critical" }) empty.put("critical", false)
            change(JSONArray(rows + empty))
        }) { Text("Добавить строку") }
    }
}

@Composable
internal fun MixOutputsEditor(outputs: JSONArray?, items: List<CatalogItem>, enabled: Boolean, change: (JSONArray) -> Unit) {
    val fields = listOf(PlanField("mixType", "Вид замеса"), PlanField("itemId", "Выходная суспензия", "item"),
        PlanField("qcRequired", "Обязателен ОТК", "boolean"), PlanField("toleranceText", "Допуск расхождения массы (дословно, если задан)"))
    PlanRows("Выходы замеса", outputs?.objects().orEmpty(), fields,
        items.filter { it.kind == "intermediate" }.associate { it.itemId to "${it.name} · ${it.sku} · ${it.unit}" }, enabled, 32, change)
}

@Composable
internal fun MixOutputsSummary(requirements: JSONObject) {
    val outputs = requirements.rows("mixOutputs")
    if (outputs.isEmpty()) Text("Выход суспензии и ОТК не указаны")
    for (row in outputs) {
        val qc = when (row.opt("qcRequired")) {
            true -> "нужен"
            false -> "не нужен"
            else -> "не указан"
        }
        Text("${row.optString("mixType")} · Суспензия ${row.optString("itemId")} · ОТК $qc · Допуск ${row.optString("toleranceText", "не задан")}")
    }
}

@Composable
internal fun StageDependenciesSummary(dependencies: JSONArray?) {
    when {
        dependencies == null -> Text("Обязательные зависимости стадий неизвестны.")
        dependencies.length() == 0 -> Text("Обязательных зависимостей стадий нет.")
        else -> for (edge in dependencies.objects()) {
            Text("${edge.optString("predecessor")} → ${edge.optString("successor")}")
        }
    }
}

@Composable
internal fun StageDependenciesEditor(dependencies: JSONArray?, stages: List<String>, enabled: Boolean, change: (JSONArray) -> Unit) {
    val options = stages.filter(String::isNotBlank).associateWith { it }
    if (dependencies == null) {
        TextButton(enabled = enabled, onClick = { change(JSONArray()) }) { Text("Подтвердить отсутствие зависимостей") }
    } else if (dependencies.length() == 0) {
        Text("Обязательных зависимостей нет.")
    }
    PlanRows("Обязательные зависимости стадий", dependencies?.objects().orEmpty(),
        listOf(PlanField("predecessor", "Предшественник", "item"), PlanField("successor", "Преемник", "item")),
        options, enabled, if (options.size >= 2) 190 else 0, change)
}

@Composable
internal fun OrderPlanEditor(
    plan: JSONObject, change: (JSONObject) -> Unit, items: List<CatalogItem>, proposed: List<CatalogItem>,
    cards: TechCardsSnapshot?, editableSource: Boolean, chief: Boolean, enabled: Boolean, linkedCard: Boolean = false,
) {
    val result = plan.parts("result")
    val source = plan.parts("source")
    val requirements = plan.parts("requirements")
    val route = plan.parts("route")
    val type = source.optString("type")
    fun edit(group: String, field: String, value: Any?) = change(revised(plan, group, revised(plan.parts(group), field, value)))
    val catalog = (proposed + items).distinctBy(CatalogItem::itemId)
    if (editableSource) {
        Text("Источник", style = MaterialTheme.typography.titleMedium)
        PlanChoice("Способ создания", type, mapOf("card" to "Техкарта", "experimental" to "Эксперимент", "copy" to "Копия ПЗ"), enabled) {
            change(revised(plan, "source", it.takeIf(String::isNotBlank)?.let { type -> JSONObject().put("type", type) }))
        }
        if ((type == "card" || type == "copy") && requirements.rows("mixOutputs").isNotEmpty()) {
            Text("Перед выбором карты или копии уберите экспериментальные выходы замеса в разделе «Эксперимент».")
        }
        if (type == "card") {
            val code = source.optString("cardId")
            val published = cards?.cards.orEmpty().filter { !it.isNull("defaultPublishedVersionId") }
            PlanChoice("Действующая техкарта", code, published.associate { it.getString("cardId") to it.getString("code") }, enabled) {
                change(revised(plan, "source", JSONObject().put("type", "card").put("cardId", it.ifBlank { null })))
            }
            val card = published.firstOrNull { it.getString("cardId") == code }
            val versions = card?.rows("versions").orEmpty()
                .filter { it.getString("status") == "published" }
            if (versions.isNotEmpty()) {
                val selected = source.optString("versionId", card?.optString("defaultPublishedVersionId").orEmpty())
                versions.firstOrNull { it.getString("versionId") == selected }?.let { MixOutputsSummary(it.parts("requirements")) }
                PlanChoice("Версия", source.optString("versionId"), mapOf("default" to "Последняя утверждённая") +
                    versions.associate { it.getString("versionId") to "Версия ${it.getInt("version")}" }, enabled) {
                    edit("source", "versionId", it.takeIf { version -> version.isNotEmpty() && version != "default" })
                }
            }
        }
        if (type == "copy") {
            PlanText(source.optString("orderId"), "UUID исходного ПЗ", enabled) { edit("source", "orderId", it.ifBlank { null }) }
            Text("Маршрут, требования и рецептура загружаются из исходного ПЗ.")
        }
    }
    Text("Плановый результат", style = MaterialTheme.typography.titleMedium)
    PlanChoice("Тип результата", result.optString("kind"), resultKinds, enabled) {
        change(revised(plan, "result", revised(result, "kind", it.ifBlank { null }).apply { remove("itemId"); remove("unit") }))
    }
    val products = catalog.filter { it.kind in resultKinds && (result.optString("kind").isEmpty() || it.kind == result.optString("kind")) }
    PlanChoice("Номенклатура", result.optString("itemId"), products.associate { it.itemId to "${it.name} · ${it.sku}" }, enabled) {
        val item = products.firstOrNull { product -> product.itemId == it }
        change(revised(plan, "result", revised(result, "itemId", item?.itemId).apply {
            put("unit", item?.unit)
            if (item != null) put("kind", item.kind)
        }))
    }
    PlanText(result.optString("format"), "Формат", enabled) { edit("result", "format", it.ifBlank { null }) }
    PlanText(result.optString("quantity"), "Количество", enabled) { edit("result", "quantity", it.ifBlank { null }?.replace(',', '.')) }
    PlanText(result.optString("unit"), "Единица учёта", enabled) { edit("result", "unit", it.ifBlank { null }) }
    PlanChoice("Приоритет", plan.optString("priority", "normal"), priorities, enabled) {
        change(revised(plan, "priority", it.ifBlank { null }))
    }
    PlanText(plan.optString("dueDate"), "Срок (ГГГГ-ММ-ДД)", enabled) { change(revised(plan, "dueDate", it.ifBlank { null })) }
    if (!editableSource || type != "copy") {
        if (!editableSource || type != "card") {
            PlanText(requirements.optString("construction"), "Конструкция", enabled) { edit("requirements", "construction", it.ifBlank { null }) }
            PlanRows("Стадии маршрута", requirements.rows("operations"), stageFields, emptyMap(), enabled, 20) {
                edit("requirements", "operations", it)
            }
            val dependencies = requirements.optJSONArray("stageDependencies")
            if (linkedCard) StageDependenciesSummary(dependencies)
            else StageDependenciesEditor(dependencies, requirements.rows("operations").map { it.optString("stage") }, enabled) {
                edit("requirements", "stageDependencies", it)
            }
            if (linkedCard) MixOutputsSummary(requirements)
            else MixOutputsEditor(requirements.optJSONArray("mixOutputs"), items, enabled) { edit("requirements", "mixOutputs", it) }
            val materialFields = listOf(
                PlanField("itemId", "Материал", "item"),
                PlanField("quantityPerBatch", recipeNormLabel(requirements), "decimal"),
            )
            PlanRows("Рецептура", requirements.rows("materials"), materialFields,
                items.filter { it.kind != "finished" }.associate { it.itemId to "${it.name} · ${it.unit}" }, enabled, 30) {
                edit("requirements", "materials", it)
            }
        }
        PlanRows("Целевые параметры", requirements.rows("targets"), targetsFields, emptyMap(), enabled, 32) { edit("requirements", "targets", it) }
        PlanRows("Критерии качества", requirements.rows("criteria"), criteriaFields, emptyMap(), enabled, 32) { edit("requirements", "criteria", it) }
        PlanChoice("Применимость замеса", route.optString("mixing"), mapOf("true" to "Нужен", "false" to "Не нужен"), enabled) {
            change(revised(plan, "route", revised(route, "mixing", it.takeIf(String::isNotBlank)?.toBooleanStrict()).apply {
                if (it != "true") remove("batches")
            }))
        }
        if (route.optBoolean("mixing")) {
            PlanRows("Замесы", route.rows("batches"), batchesFields, emptyMap(), enabled, 32) { edit("route", "batches", it) }
        }
    }
    if (chief) PlanRows("Потребность в полуфабрикатах", route.rows("needs"), needsFields,
        items.filter { it.kind == "intermediate" }.associate { it.itemId to "${it.name} · ${it.unit}" }, enabled, 32) {
        edit("route", "needs", it)
    }
    if (editableSource) Text("Для подбора суспензии сохраните черновик и нажмите «Проверить полноту».")
    for (row in route.rows("selections")) Text(selectionLabel(row))
    if (chief && route.rows("selections").isNotEmpty()) {
        TextButton(enabled = enabled, onClick = { edit("route", "selections", JSONArray()) }) { Text("Снять выбор суспензии") }
    }
}

@Composable
internal fun DraftOrderActions(draft: DraftView, busy: Boolean, request: OrderRequest, edit: (DraftSpec) -> Unit) {
    if (draft.version.spec.orderPlan == null || draft.status != "Подтверждено сервером") return
    var force by remember(draft.version.id) { mutableStateOf(false) }
    var reason by remember(draft.version.id) { mutableStateOf("") }
    var feedback by remember(draft.version.id, draft.version.revision) { mutableStateOf<String?>(null) }
    var pending by remember(draft.version.id) { mutableStateOf<Attempt?>(null) }
    val orderId = remember(draft.version.id) { UUID.randomUUID().toString() }
    var proposal by remember(draft.version.id, draft.version.revision) { mutableStateOf<JSONObject?>(null) }
    val body = { JSONObject().put("draftId", draft.version.id).put("draftRevision", draft.version.revision) }
    OutlinedButton(enabled = !busy, onClick = {
        proposal = null
        request.send("$ordersPath/validate", body(), null) { result ->
            proposal = result.optJSONObject("suspensionProposal")
            feedback = result.getJSONArray("routeBlockers").let { blockers ->
                (0 until blockers.length()).joinToString(". ") { blockers.getString(it) }
                    .ifBlank { "План прошёл проверку полноты." }
            }
        }
    }) { Text("Проверить полноту") }
    proposal?.let { offer ->
        val stages = offer.getJSONArray("stages")
        Text("Стадии по требованиям · " + (0 until stages.length()).joinToString(" · ") { stages.getString(it) })
        for (row in offer.rows("choices")) {
            val unit = row.getString("unit")
            OutlinedButton(enabled = !busy, onClick = {
                val selection = JSONObject(row, arrayOf("positionId", "quantity", "unit"))
                val plan = JSONObject(draft.version.spec.orderPlan)
                plan.put("route", plan.parts("route").put("selections", JSONArray().put(selection)))
                edit(draft.version.spec.copy(orderPlan = canonicalOrderPlan(plan)))
            }) {
                Text("Выбрать ${row.getString("quantity")} $unit без резерва · ${row.getString("name")} · " +
                    "партия ${row.getString("lotNumber")} · ${row.getString("packageCode")} · " +
                    "${row.getString("workshopCode")} / ${row.getString("locationCode")} · свободно ${row.getString("availableQuantity")} $unit")
            }
        }
    }
    fun submit(action: String) {
        val input = body().put("orderId", orderId).put("action", action).put("reason", reason.trim())
        val fingerprint = input.toString()
        val attempt = pending?.takeIf { it.fingerprint == fingerprint } ?: Attempt(fingerprint)
        pending = attempt
        request.send(ordersPath, input, attempt.key) {
            feedback = "${it.getString("number")} · ${statusLabels[it.getString("status")]} · Подтверждено сервером"
            pending = null
            force = false
        }
    }
    if (force) {
        PlanText(reason, "Причина форсирования", !busy) { reason = it }
        Button(enabled = !busy && reason.isNotBlank(), onClick = { submit("force_approve") }) { Text("Подтвердить форсирование") }
        TextButton(enabled = !busy, onClick = { force = false }) { Text("Закрыть") }
    } else {
        Button(enabled = !busy, onClick = { submit("submit") }) { Text("Направить технологу") }
        OutlinedButton(enabled = !busy, onClick = { force = true }) { Text("Форсировать") }
    }
    feedback?.let { Text(it) }
}

@Composable
internal fun ProductionOrderScreen(
    chief: Boolean, busy: Boolean, items: List<CatalogItem>, cards: TechCardsSnapshot?, request: OrderRequest,
) {
    var list by remember { mutableStateOf<List<JSONObject>?>(null) }
    var selected by remember { mutableStateOf<JSONObject?>(null) }
    var editing by remember { mutableStateOf(false) }
    var action by remember { mutableStateOf<String?>(null) }
    var pending by remember { mutableStateOf<Attempt?>(null) }
    fun refresh() = request.send(ordersPath, null, null) { list = it.rows("orders") }
    Text("ПЗ", style = MaterialTheme.typography.titleLarge)
    OutlinedButton(enabled = !busy, onClick = ::refresh) { Text("Загрузить ПЗ по Wi-Fi") }
    if (list?.isEmpty() == true) Text("Направленных ПЗ пока нет")
    for (entry in list.orEmpty()) {
        val id = entry.getString("orderId")
        TextButton(enabled = !busy, onClick = {
            request.send("$ordersPath/$id", null, null) {
                selected = it
                editing = false
                action = null
            }
        }) { Text("${entry.getString("number")} · ${entry.getString("title")}") }
        Text("${statusLabels[entry.getString("status")]} · Версия ${entry.getInt("version")} · ${priorities[entry.optString("priority")] ?: ""}")
    }
    val order = selected ?: return
    val current = order.getString("currentVersionId")
    val version = order.rows("versions").first { it.getString("versionId") == current }
    val snapshot = version.getJSONObject("snapshot")
    val plan = snapshot.getJSONObject("plan")
    val status = order.getString("status")
    val history = order.rows("decisions")
    val returned = history.lastOrNull { it.getString("action") == "return" }
    val withdrawn = version.getBoolean("cardWithdrawn")
    val withdrawal = history.firstOrNull { it.getString("versionId") == current && it.getString("action").endsWith("_after_withdrawal") }
    val path = "$ordersPath/${order.getString("orderId")}"
    fun mutate(endpoint: String, body: JSONObject) {
        val fingerprint = endpoint + body.toString()
        val attempt = pending?.takeIf { it.fingerprint == fingerprint } ?: Attempt(fingerprint)
        pending = attempt
        request.send("$path/$endpoint", body, attempt.key) {
            selected = it
            editing = false
            action = null
            pending = null
            val newVersion = it.rows("versions").first { version -> version.getString("versionId") == it.getString("currentVersionId") }
            list = list?.map { summary ->
                if (summary.getString("orderId") != it.getString("orderId")) summary
                else JSONObject(summary.toString()).put("status", it.getString("status")).put("version", newVersion.getInt("version"))
                    .put("title", newVersion.getJSONObject("snapshot").getString("title"))
            }
        }
    }
    HorizontalDivider()
    Text("${order.getString("number")} · ${snapshot.getString("title")}", style = MaterialTheme.typography.titleMedium)
    Text("${statusLabels[status]} · Версия ${version.getInt("version")} · Подтверждено сервером")
    Text("UUID ПЗ · ${order.getString("orderId")}")
    Text(snapshot.getString("description"))
    OrderPlanSummary(snapshot)
    if (status == "returned" && returned != null) Text("Замечание технолога · ${returned.getString("reason")}")
    if (withdrawn) Text(withdrawal?.let { decisions[it.getString("action")] } ?: "Техкарта отозвана. Незапущенные стадии требуют решения.")
    if (!editing && action == null) {
        if (status != "returned" || chief) Button(enabled = !busy, onClick = { editing = true }) { Text("Изменить требования") }
        if (!chief && status == "submitted") {
            Button(enabled = !busy && !withdrawn, onClick = { action = "approve" }) { Text("Утвердить") }
            OutlinedButton(enabled = !busy, onClick = { action = "return" }) { Text("Вернуть на доработку") }
        }
        if (chief && status != "approved") Button(enabled = !busy && !withdrawn, onClick = { action = "force_approve" }) { Text("Форсировать") }
        if (chief && status == "returned") {
            Button(enabled = !busy && !withdrawn && returned?.optString("versionId") != current, onClick = { action = "resubmit" }) {
                Text("Направить повторно")
            }
        }
        if (status == "approved" && withdrawn && withdrawal == null) {
            Button(enabled = !busy, onClick = { action = "continue_after_withdrawal" }) { Text("Разрешить продолжение") }
            OutlinedButton(enabled = !busy, onClick = { action = "pause_after_withdrawal" }) { Text("Приостановить") }
        }
    }
    action?.let { active ->
        var reason by remember(current, active) { mutableStateOf("") }
        PlanText(reason, "Причина или комментарий", !busy) { reason = it }
        Button(enabled = !busy && (active in setOf("approve", "resubmit") || reason.isNotBlank()), onClick = {
            mutate("decision", JSONObject().put("baseVersionId", current).put("action", active).put("reason", reason.trim()))
        }) { Text("Подтвердить решение") }
        TextButton(enabled = !busy, onClick = { action = null }) { Text("Закрыть") }
    }
    if (editing) key(current) {
        var title by remember { mutableStateOf(snapshot.getString("title")) }
        var description by remember { mutableStateOf(snapshot.getString("description")) }
        var reason by remember { mutableStateOf("") }
        var editedPlan by remember { mutableStateOf(plan) }
        var cardDraft by remember { mutableStateOf(false) }
        var replacement by remember { mutableStateOf("") }
        var proposed by remember { mutableStateOf(snapshot.rows("proposedItems").map(CatalogItem::from)) }
        var editItem by remember { mutableStateOf<CatalogItem?>(null) }
        PlanText(title, "Название", !busy) { title = it }
        PlanText(description, "Описание", !busy) { description = it }
        for (item in proposed) {
            CatalogItemSummary(item)
            TextButton(enabled = !busy && editItem == null, onClick = { editItem = item }) { Text("Редактировать проектную позицию") }
        }
        editItem?.let { item ->
            CatalogItemEditor(item, warehouse = false, busy = busy) { saved ->
                proposed = proposed.map { if (it.itemId == saved.itemId) saved else it }
                editItem = null
            }
        }
        OrderPlanEditor(editedPlan, { editedPlan = it }, items, proposed, cards, editableSource = false, chief = chief, enabled = !busy,
            linkedCard = !version.isNull("cardVersionId"))
        if (!version.isNull("cardVersionId")) {
            PlanChoice("Отдельный черновик техкарты", cardDraft.toString(), mapOf("true" to "Создать", "false" to "Без отдельного черновика"), !busy) {
                cardDraft = it == "true"
            }
        }
        if (!version.isNull("cardVersionId")) {
            PlanChoice("Заменить версию техкарты", replacement,
                cards?.cards.orEmpty().filter { !it.isNull("defaultPublishedVersionId") }
                    .associate { it.getString("cardId") to it.getString("code") }, !busy) { replacement = it }
        }
        PlanText(reason, "Причина изменения", !busy) { reason = it }
        Button(enabled = !busy && reason.isNotBlank() && editItem == null, onClick = {
            val body = JSONObject().put("baseVersionId", current).put("title", title).put("description", description)
                .put("reason", reason.trim()).put("plan", editedPlan).put("cardDraft", cardDraft)
                .put("proposedItems", JSONArray(proposed.map(CatalogItem::json)))
            if (replacement.isNotBlank()) body.put("replacementCard", JSONObject().put("cardId", replacement))
            mutate("versions", body)
        }) { Text("Сохранить версию") }
        TextButton(enabled = !busy, onClick = { editing = false }) { Text("Закрыть") }
    }
    var showHistory by remember(current) { mutableStateOf(false) }
    OutlinedButton(onClick = { showHistory = !showHistory }) { Text(if (showHistory) "Скрыть историю" else "Версии и решения") }
    if (showHistory) {
        for (decision in history) Text("${decisions[decision.getString("action")]} · ${decision.getString("reason")} · ${decision.getString("at")} · ${decision.getString("authorId")}")
        for (record in order.rows("versions")) {
            Text("Версия ${record.getInt("version")} · ${record.getString("reason")} · ${record.getString("at")} · ${record.getString("authorId")}")
            if (record.getBoolean("proposal")) Text("Предложение")
            if (!record.isNull("cardDraftVersionId")) Text("Черновая версия карты · ${record.getString("cardDraftVersionId")}")
            OrderPlanSummary(record.getJSONObject("snapshot"))
        }
    }
}

@Composable
private fun OrderPlanSummary(snapshot: JSONObject) {
    val plan = snapshot.getJSONObject("plan")
    val result = plan.parts("result")
    val requirements = plan.parts("requirements")
    val route = plan.parts("route")
    Text("${result.optString("quantity")} ${result.optString("unit")} · ${result.optString("format")}")
    if (plan.has("dueDate")) Text("Срок · ${plan.getString("dueDate")}")
    if (requirements.has("construction")) Text(requirements.getString("construction"))
    for (item in snapshot.rows("proposedItems")) CatalogItemSummary(CatalogItem.from(item))
    StageDependenciesSummary(requirements.optJSONArray("stageDependencies"))
    for (stage in requirements.rows("operations")) Text("${stage.optString("stage")} · ${stage.optString("requirements")}")
    for (criterion in requirements.rows("criteria")) Text(
        "${criterion.optString("field")} · ${comparisons[criterion.optString("comparison")]} ${criterion.optString("value")} ${criterion.optString("unit")} · ${criterion.optString("method")}")
    for (target in requirements.rows("targets")) Text("${target.optString("field")} · ${target.optString("value")} ${target.optString("unit")}")
    if (route.optBoolean("mixing")) MixOutputsSummary(requirements)
    for (batch in route.rows("batches")) Text("${batch.optString("mixType", "Вид не указан")} · ${batch.optString("count")} × ${batch.optString("mass")} ${batch.optString("unit")}")
    for (row in route.rows("selections")) Text(selectionLabel(row))
}
