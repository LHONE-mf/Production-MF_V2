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
import java.time.Instant
import java.util.UUID

internal const val techCardsPath = "/production-orders/tech-cards"
internal val techCardRoles = setOf("chief", "technologist")
private val statuses = mapOf("draft" to "Черновик", "proposal" to "Предложение", "published" to "Утверждена", "withdrawn" to "Отозвана")

data class TechCardsSnapshot(val asOf: Instant, val cards: List<JSONObject>) {
    companion object {
        fun from(json: JSONObject) = TechCardsSnapshot(Instant.parse(json.getString("asOf")), json.getJSONArray("cards").objects())
    }
}

internal data class TechCardEdit(val cardId: String, val baseVersionId: String?, val requirements: JSONObject)
private data class Decision(val cardId: String, val versionId: String, val withdraw: Boolean)
private data class Stage(val stage: String = "", val critical: Boolean = false, val requirements: String = "") {
    fun json() = JSONObject().put("stage", stage.trim()).put("critical", critical).put("requirements", requirements.trim())
}
private data class Material(val itemId: String = "", val quantity: String = "", val preparationRequired: Boolean? = null) {
    fun json() = JSONObject().put("itemId", itemId).put("quantityPerBatch", quantity.trim().replace(',', '.'))
        .putOpt("preparationRequired", preparationRequired)
}

internal fun recipeNormLabel(requirements: JSONObject): String {
    val basis = requirements.optJSONObject("recipeBasis")
    val mass = basis?.opt("mass") as? String
    val unit = basis?.opt("unit") as? String
    return if (mass.isNullOrBlank() || unit.isNullOrBlank()) "Норма · базовая масса не указана"
    else "Норма на $mass $unit"
}

@Composable
internal fun TechCardsScreen(snapshot: TechCardsSnapshot, materials: List<CatalogItem>, busy: Boolean, model: FoundationModel) {
    var edit by remember { mutableStateOf<TechCardEdit?>(null) }
    var decision by remember { mutableStateOf<Decision?>(null) }
    var pending by remember { mutableStateOf<Pair<String, String>?>(null) }
    fun submit(path: String, body: JSONObject, finished: () -> Unit) {
        val fingerprint = path + body.toString()
        val key = pending?.takeIf { it.first == fingerprint }?.second ?: UUID.randomUUID().toString()
        pending = fingerprint to key
        model.writeTechCard(path, body, key) {
            pending = null
            finished()
        }
    }
    Text("Техкарты", style = MaterialTheme.typography.titleLarge)
    Text("Подтверждено сервером: ${snapshot.asOf}")
    Button(enabled = !busy, onClick = {
        edit = TechCardEdit(UUID.randomUUID().toString(), null, JSONObject())
        decision = null
    }) { Text("Новая техкарта") }
    OutlinedButton(enabled = !busy, onClick = model::refresh) { Text("Обновить техкарты") }
    edit?.let { active ->
        key(active) {
            TechCardEditor(active, materials, busy, { edit = null }) { path, body ->
                submit(path, body) { edit = null }
            }
        }
    }
    if (snapshot.cards.isEmpty()) Text("Техкарт пока нет")
    for (card in snapshot.cards) {
        HorizontalDivider()
        val cardId = card.getString("cardId")
        val head = card.getString("headVersionId")
        Text(card.getString("code"), style = MaterialTheme.typography.titleMedium)
        for (version in card.getJSONArray("versions").objects()) {
            val versionId = version.getString("versionId")
            val status = version.getString("status")
            val requirements = version.getJSONObject("requirements")
            Text("Версия ${version.getInt("version")} · ${statuses.getValue(status)}")
            if (card.optString("defaultPublishedVersionId") == versionId) Text("По умолчанию для нового ПЗ")
            Text("${version.getString("reason")} · ${version.getString("at")} · ${version.getString("authorId")}")
            requirements.optJSONObject("applicability")?.let { Text("${it.getString("product")} · ${it.getString("format")}") }
            MixOutputsSummary(requirements)
            StageDependenciesSummary(requirements.optJSONArray("stageDependencies"))
            requirements.optJSONArray("operations")?.objects()?.forEach {
                Text("${it.getString("stage")} · ${it.getString("requirements")}")
            }
            requirements.optJSONArray("materials")?.objects()?.forEach { material ->
                val item = materials.firstOrNull { it.itemId == material.getString("itemId") }
                val quantity = material.opt("quantityPerBatch") as? String
                val value = if (quantity.isNullOrBlank()) "не указана" else listOfNotNull(quantity, item?.unit).joinToString(" ")
                Text("${item?.sku ?: material.getString("itemId")} · ${recipeNormLabel(requirements)} · $value")
            }
            version.getJSONArray("decisions").objects().forEach {
                Text("${statuses.getValue(it.getString("status"))} · ${it.getString("reason")} · ${it.getString("at")} · ${it.getString("authorId")}")
            }
            TextButton(enabled = !busy, onClick = { edit = TechCardEdit(cardId, head, requirements); decision = null }) {
                Text("Подготовить новую версию")
            }
            if ((status == "draft" && versionId == head) || status == "published") {
                TextButton(enabled = !busy, onClick = { decision = Decision(cardId, versionId, status == "published"); edit = null }) {
                    Text(if (status == "published") "Отозвать" else "Утвердить")
                }
            }
            decision?.takeIf { it.versionId == versionId }?.let { action ->
                key(action) {
                    var reason by remember { mutableStateOf("") }
                    var severity by remember { mutableStateOf<String?>(null) }
                    OutlinedTextField(reason, { reason = it }, label = { Text("Основание") }, enabled = !busy, modifier = Modifier.fillMaxWidth())
                    if (action.withdraw) CardChoice("Выберите критичность", severity, listOf("critical", "noncritical"), busy,
                        { if (it == "critical") "Критическая ошибка" else "Некритическая ошибка" }) { severity = it }
                    Button(enabled = !busy && reason.isNotBlank() && (!action.withdraw || severity != null), onClick = {
                        val body = JSONObject().put("action", if (action.withdraw) "withdraw" else "publish").put("reason", reason.trim())
                        if (action.withdraw) body.put("severity", severity)
                        submit("$techCardsPath/${action.cardId}/versions/${action.versionId}/decision", body) { decision = null }
                    }) { Text("Подтвердить решение по Wi-Fi") }
                    TextButton(enabled = !busy, onClick = { decision = null }) { Text("Закрыть") }
                }
            }
        }
    }
}

@Composable
private fun <T> CardChoice(label: String, current: T?, list: List<T>, busy: Boolean, caption: (T) -> String, onSelect: (T) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        OutlinedButton(enabled = !busy, onClick = { open = true }) { Text(current?.let(caption) ?: label) }
        DropdownMenu(open, { open = false }) {
            list.forEach { item -> DropdownMenuItem(text = { Text(caption(item)) }, onClick = { onSelect(item); open = false }) }
        }
    }
}

@Composable
internal fun TechCardEditor(edit: TechCardEdit, items: List<CatalogItem>, busy: Boolean, close: () -> Unit, send: (String, JSONObject) -> Unit) {
    val applies = edit.requirements.optJSONObject("applicability")
    var code by remember { mutableStateOf("") }
    var product by remember { mutableStateOf(applies?.optString("product").orEmpty()) }
    var format by remember { mutableStateOf(applies?.optString("format").orEmpty()) }
    var result by remember { mutableStateOf(applies?.optString("resultKind") ?: "finished") }
    var stages by remember { mutableStateOf(edit.requirements.optJSONArray("operations")?.objects()?.map {
        Stage(it.getString("stage"), it.getBoolean("critical"), it.getString("requirements"))
    }.orEmpty()) }
    var stageDependencies by remember { mutableStateOf(edit.requirements.optJSONArray("stageDependencies")) }
    var outputs by remember { mutableStateOf(edit.requirements.optJSONArray("mixOutputs")) }
    var materials by remember { mutableStateOf(edit.requirements.optJSONArray("materials")?.objects()?.map {
        Material(it.getString("itemId"), (it.opt("quantityPerBatch") as? String).orEmpty(),
            it.opt("preparationRequired") as? Boolean)
    }.orEmpty()) }
    var reason by remember { mutableStateOf("") }
    if (edit.baseVersionId == null) {
        OutlinedTextField(code, { code = it }, label = { Text("Код техкарты") }, enabled = !busy, modifier = Modifier.fillMaxWidth())
    }
    OutlinedTextField(product, { product = it }, label = { Text("Изделие") }, enabled = !busy, modifier = Modifier.fillMaxWidth())
    OutlinedTextField(format, { format = it }, label = { Text("Формат") }, enabled = !busy, modifier = Modifier.fillMaxWidth())
    CardChoice("Тип результата", result, listOf("finished", "intermediate"), busy,
        { if (it == "finished") "Готовое изделие" else "Полуфабрикат" }) { result = it }
    stages.forEachIndexed { index, stage ->
        HorizontalDivider()
        fun change(next: Stage) { stages = stages.mapIndexed { i, previous -> if (i == index) next else previous } }
        OutlinedTextField(stage.stage, { change(stage.copy(stage = it)) }, label = { Text("Стадия") }, enabled = !busy, modifier = Modifier.fillMaxWidth())
        OutlinedTextField(stage.requirements, { change(stage.copy(requirements = it)) }, label = { Text("Требования") },
            enabled = !busy, modifier = Modifier.fillMaxWidth())
        OutlinedButton(enabled = !busy, onClick = { change(stage.copy(critical = !stage.critical)) }) {
            Text(if (stage.critical) "Критический старт" else "Обычный старт")
        }
        TextButton(enabled = !busy, onClick = { stages = stages.filterIndexed { i, _ -> i != index } }) { Text("Убрать операцию") }
    }
    if (stages.size < 20) TextButton(enabled = !busy, onClick = { stages = stages + Stage() }) { Text("Добавить операцию") }
    StageDependenciesEditor(stageDependencies, stages.map { it.stage.trim() }, !busy) { stageDependencies = it }
    MixOutputsEditor(outputs, items, !busy) { outputs = it }
    materials.forEachIndexed { index, material ->
        HorizontalDivider()
        fun change(next: Material) { materials = materials.mapIndexed { i, previous -> if (i == index) next else previous } }
        val item = items.firstOrNull { it.itemId == material.itemId }
        CardChoice("Выберите материал", item, items, busy, { "${it.sku} · ${it.name}" }) {
            if (it.itemId != material.itemId) change(Material(it.itemId, material.quantity))
        }
        OutlinedTextField(material.quantity, { change(material.copy(quantity = it)) },
            label = { Text(listOfNotNull(recipeNormLabel(edit.requirements), item?.unit).joinToString(" · ")) }, enabled = !busy, modifier = Modifier.fillMaxWidth())
        TextButton(enabled = !busy, onClick = { materials = materials.filterIndexed { i, _ -> i != index } }) { Text("Убрать материал") }
    }
    if (items.isNotEmpty() && materials.size < 30) TextButton(enabled = !busy, onClick = { materials = materials + Material() }) { Text("Добавить материал") }
    OutlinedTextField(reason, { reason = it }, label = { Text("Причина изменения") }, enabled = !busy, modifier = Modifier.fillMaxWidth())
    Button(enabled = !busy && (edit.baseVersionId != null || code.isNotBlank()) && reason.isNotBlank() &&
        (product.isNotBlank() == format.isNotBlank()) && stages.all { it.stage.isNotBlank() && it.requirements.isNotBlank() } &&
        materials.all { it.itemId.isNotBlank() && it.quantity.isNotBlank() }, onClick = {
        val requirements = JSONObject(edit.requirements.toString())
            .put("operations", JSONArray(stages.map(Stage::json)))
            .put("stageDependencies", stageDependencies)
            .put("mixOutputs", outputs)
            .put("materials", JSONArray(materials.map(Material::json)))
        requirements.remove("applicability")
        if (product.isNotBlank()) {
            val target = JSONObject().put("product", product.trim()).put("format", format.trim()).put("resultKind", result)
            if (applies?.optString("product") == product.trim() && applies.optString("resultKind") == result) {
                if (applies.has("itemId")) target.put("itemId", applies.getString("itemId"))
            }
            requirements.put("applicability", target)
        }
        val body = JSONObject().put("reason", reason.trim()).put("requirements", requirements)
        if (edit.baseVersionId == null) send(techCardsPath, body.put("cardId", edit.cardId).put("code", code.trim()))
        else send("$techCardsPath/${edit.cardId}/versions", body.put("baseVersionId", edit.baseVersionId))
    }) { Text("Сохранить черновик по Wi-Fi") }
    TextButton(enabled = !busy, onClick = close) { Text("Закрыть редактор") }
}
