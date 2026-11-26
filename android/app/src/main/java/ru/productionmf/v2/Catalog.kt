package ru.productionmf.v2

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import org.json.JSONObject
import java.time.Instant

internal val catalogRoles = setOf("chief", "technologist", "warehouse", "qa")
private val kindLabels = mapOf(
    "raw" to "Сырьё", "material" to "Вспомогательный материал",
    "intermediate" to "Полуфабрикат", "finished" to "Готовое изделие",
)

data class CatalogItem(val itemId: String, val sku: String, val name: String, val kind: String, val unit: String) {
    fun fields() = listOf(itemId, sku, name, kind, unit)
    fun valid() = validUuid(itemId) && kind in kindLabels &&
        listOf(sku to 80, name to 160, unit to 32).all { (value, limit) ->
            value.isNotBlank() && value.codePointCount(0, value.length) <= limit &&
                '\u0000' !in value && Charsets.UTF_8.newEncoder().canEncode(value)
        }
    fun json() = JSONObject().put("itemId", itemId).put("sku", sku).put("name", name).put("kind", kind).put("unit", unit)

    companion object {
        fun from(json: JSONObject) = CatalogItem(
            json.get("itemId") as String, json.get("sku") as String, json.get("name") as String,
            json.get("kind") as String, json.get("unit") as String,
        ).also { require(it.valid()) }
    }
}

data class CatalogSnapshot(val asOf: Instant, val items: List<CatalogItem>) {
    companion object {
        fun from(json: JSONObject) = CatalogSnapshot(
            Instant.parse(json.get("asOf") as String), json.getJSONArray("items").objects().map(CatalogItem::from),
        ).also { require(it.items.map(CatalogItem::itemId).distinct().size == it.items.size) }
    }
}

@Composable
internal fun CatalogItemEditor(item: CatalogItem, warehouse: Boolean, busy: Boolean, save: (CatalogItem) -> Unit) {
    var sku by remember(item) { mutableStateOf(item.sku) }
    var name by remember(item) { mutableStateOf(item.name) }
    var unit by remember(item) { mutableStateOf(item.unit) }
    var kind by remember(item) { mutableStateOf(item.kind) }
    var expanded by remember { mutableStateOf(false) }
    OutlinedTextField(sku, { sku = it }, enabled = !busy, label = { Text("Артикул") }, modifier = Modifier.fillMaxWidth())
    OutlinedTextField(name, { name = it }, enabled = !busy, label = { Text("Наименование") }, modifier = Modifier.fillMaxWidth())
    OutlinedTextField(unit, { unit = it }, enabled = !busy, label = { Text("Единица учёта") }, modifier = Modifier.fillMaxWidth())
    OutlinedButton(enabled = !busy, onClick = { expanded = true }) { Text(kindLabels.getValue(kind)) }
    DropdownMenu(expanded, onDismissRequest = { expanded = false }) {
        for ((value, label) in kindLabels) {
            if (!warehouse || value in setOf("raw", "material")) {
                DropdownMenuItem(text = { Text(label) }, onClick = { kind = value; expanded = false })
            }
        }
    }
    val edited = item.copy(sku = sku.trim(), name = name.trim(), kind = kind, unit = unit.trim())
    Button(enabled = !busy && edited.valid(), onClick = { save(edited) }) {
        Text(if (warehouse) "Сохранить в каталоге по Wi-Fi" else "Сохранить позицию черновика")
    }
}

@Composable
internal fun CatalogItemSummary(item: CatalogItem) {
    Text("${item.sku} · ${item.name} · ${kindLabels.getValue(item.kind)} · ${item.unit}")
}
