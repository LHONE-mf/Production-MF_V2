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
import androidx.room.withTransaction
import org.json.JSONArray
import org.json.JSONObject
import java.math.BigDecimal
import java.time.Instant
import java.time.LocalDate
import java.util.UUID

internal val inventoryRoles = setOf("chief", "warehouse", "qa")

data class StorageLocation(val locationId: String, val code: String)
private val stockAmount = Regex("""(0|[1-9][0-9]*)(\.[0-9]+)?""")
data class InventorySnapshot(val asOf: Instant, val locations: List<StorageLocation>, val positions: List<JSONObject>, val movements: List<JSONObject>) {
    companion object {
        fun from(json: JSONObject) = InventorySnapshot(
            Instant.parse(json.getString("asOf")),
            json.getJSONArray("locations").objects().map { StorageLocation(it.getString("locationId"), it.getString("code")) },
            json.getJSONArray("positions").objects().onEach { row ->
                fun amount(field: String): BigDecimal {
                    val value = row.get(field) as String
                    require(stockAmount.matches(value))
                    return value.toBigDecimal()
                }
                val physical = amount("physicalQuantity")
                val reserved = amount("reservedQuantity")
                val isolated = if (row.has("isolatedQuantity")) amount("isolatedQuantity") else BigDecimal.ZERO
                require(isolated <= physical)
                if (!row.isNull("qualityReason")) {
                    require((row.get("qualityReason") as String).isNotBlank() && row.get("qualityState") != "eligible")
                }
                val expected = when (row.get("qualityState")) {
                    "eligible" -> (physical - reserved - isolated).max(BigDecimal.ZERO)
                    "restricted", "unknown" -> BigDecimal.ZERO
                    else -> error("Неизвестное состояние качества")
                }
                require(amount("availableQuantity").compareTo(expected) == 0)
            },
            json.getJSONArray("movements").objects(),
        )
    }
}

data class InboundPackage(val handlingUnitId: String, val code: String = "", val kind: String = "", val quantity: String = "") {
    fun fields() = listOf(handlingUnitId, code, kind, quantity)
    fun json() = JSONObject().put("handlingUnitId", handlingUnitId).put("code", code).put("kind", kind).put("quantity", quantity)
    companion object {
        fun from(json: JSONObject) = InboundPackage(json.getString("handlingUnitId"), json.getString("code"),
            json.getString("kind"), json.getString("quantity"))
    }
}

data class InboundReceipt(
    val positionId: String, val lotId: String, val itemId: String, val lotNumber: String, val supplierLot: String?,
    val manufacturer: String?, val supplier: String, val locationId: String, val quantity: String,
    val inputCheckRequired: Boolean, val arrivedAt: String, val manufacturedOn: String?, val originalExpiresAt: String?,
    val packaging: List<InboundPackage>, val arrivalAtCapture: Boolean = false, val anchorUncertaintyMillis: Long = 0,
    val supplierCharacteristics: List<SupplierCharacteristic> = emptyList(),
) {
    fun fields(version: Int) = listOf(
        positionId, lotId, itemId, lotNumber, supplierLot.orEmpty(), manufacturer.orEmpty(), supplier, locationId, quantity,
        if (if (version == 1) inputCheckRequired else arrivalAtCapture) "1" else "0", arrivedAt, manufacturedOn.orEmpty(), originalExpiresAt.orEmpty(), packaging.size,
    ) + packaging.flatMap(InboundPackage::fields) + if (version == 2) {
        listOf(anchorUncertaintyMillis, supplierCharacteristics.size) + supplierCharacteristics.flatMap(SupplierCharacteristic::fields)
    } else emptyList()

    fun json(version: Int) = JSONObject().put("positionId", positionId).put("lotId", lotId).put("itemId", itemId)
        .put("lotNumber", lotNumber).put("supplierLot", supplierLot).put("manufacturer", manufacturer).put("supplier", supplier)
        .put("locationId", locationId).put("quantity", quantity)
        .put("arrivedAt", arrivedAt).put("manufacturedOn", manufacturedOn).put("originalExpiresAt", originalExpiresAt)
        .put("packaging", JSONArray(packaging.map(InboundPackage::json)))
        .apply {
            if (version == 1) put("inputCheckRequired", inputCheckRequired)
            else {
                put("arrivalAtCapture", arrivalAtCapture)
                put("anchorUncertaintyMillis", anchorUncertaintyMillis)
                if (supplierCharacteristics.isNotEmpty()) put("supplierCharacteristics", JSONArray(supplierCharacteristics.map(SupplierCharacteristic::json)))
            }
        }

    fun validate() {
        require(listOf(positionId, lotId, itemId, locationId).all(::validUuid))
        require(validField(lotNumber, 120) && validField(supplier, 160))
        require((supplierLot == null || validField(supplierLot, 120)) && (manufacturer == null || validField(manufacturer, 160)))
        val arrival = Instant.parse(arrivedAt)
        manufacturedOn?.let { require(!LocalDate.parse(it).isAfter(LocalDate.parse(arrivedAt.take(10)))) }
        originalExpiresAt?.let { Instant.parse(it) }
        require(arrival.toString() == arrivedAt)
        require(anchorUncertaintyMillis in 0..30_000 && supplierCharacteristics.size <= 40)
        supplierCharacteristics.forEach {
            require(validField(it.name, 120) && (it.unit == null || validField(it.unit, 40)) &&
                (it.value == null || validField(it.value, 400)))
        }
        require(packaging.size in 1..40 && packaging.all {
            validUuid(it.handlingUnitId) && validField(it.code, 120) && validField(it.kind, 80) && quantityPattern.matches(it.quantity)
        } && packaging.map { it.handlingUnitId }.distinct().size == packaging.size &&
            packaging.map { it.code.lowercase() }.distinct().size == packaging.size)
        require(quantityPattern.matches(quantity) && packaging.sumOf { it.quantity.toBigDecimal() }.compareTo(quantity.toBigDecimal()) == 0)
    }

    companion object {
        fun from(json: JSONObject): InboundReceipt {
            fun optional(key: String) = json.optString(key).takeIf { it.isNotEmpty() }
            return InboundReceipt(json.getString("positionId"), json.getString("lotId"), json.getString("itemId"),
                json.getString("lotNumber"), optional("supplierLot"), optional("manufacturer"), json.getString("supplier"),
                json.getString("locationId"), json.getString("quantity"), json.optBoolean("inputCheckRequired", true), json.getString("arrivedAt"),
                optional("manufacturedOn"), optional("originalExpiresAt"), json.getJSONArray("packaging").objects().map(InboundPackage::from),
                json.optBoolean("arrivalAtCapture"), json.optLong("anchorUncertaintyMillis"),
                json.optJSONArray("supplierCharacteristics")?.objects()?.map(SupplierCharacteristic::from).orEmpty())
                .also { it.validate() }
        }
    }
}

data class SupplierCharacteristic(val name: String, val unit: String?, val value: String?) {
    fun fields() = listOf(name, unit.orEmpty(), value.orEmpty())
    fun json() = JSONObject().put("name", name).put("unit", unit).put("value", value)
    companion object {
        fun from(json: JSONObject) = SupplierCharacteristic(json.getString("name"),
            json.optString("unit").ifBlank { null }, json.optString("value").ifBlank { null })
    }
}

private val quantityPattern = Regex("(?=.{1,36}$)([1-9][0-9]*(\\.[0-9]+)?|0\\.[0-9]*[1-9][0-9]*)")
private fun validField(value: String, maximum: Int) = value.isNotBlank() && value.codePointCount(0, value.length) <= maximum &&
    '\u0000' !in value && Charsets.UTF_8.newEncoder().canEncode(value)

data class PendingInbound(val eventId: String, val actionId: String, val receipt: InboundReceipt, val status: DraftOutbox)

internal suspend fun ProfileStore.inboundViews() = use { db ->
    db.withTransaction {
        val dao = db.drafts()
        dao.outstanding().mapNotNull { row ->
            val event = JSONObject(row.original)
            if (event.getString("type") != "inventory_inbound") return@mapNotNull null
            PendingInbound(row.eventId, event.getString("physicalActionId"),
                InboundReceipt.from(event.getJSONObject("payload")), checkNotNull(dao.outbox(row.eventId)))
        }
    }
}

internal suspend fun ProfileStore.saveInbound(actionId: String, input: InboundReceipt, permit: OfflinePermit, clock: () -> PermitClock) {
    input.validate()
    require(validUuid(actionId))
    use { db -> db.withTransaction {
        val elapsed = permit.time(clock()) ?: throw IllegalArgumentException("Подтвердите допуск по Wi-Fi")
        require(permit.canInbound && permit.author == employeeId)
        val eventId = UUID.randomUUID().toString()
        val occurredAt = Instant.ofEpochMilli(permit.issuedAt + elapsed).toString()
        val version = if (permit.canCaptureInbound) 2 else 1
        require(version == 2 || input.supplierCharacteristics.isEmpty()) { "Чтобы сохранить характеристики, обновите допуск по Wi-Fi" }
        val recorded = input.copy(
            arrivedAt = if (input.arrivalAtCapture) occurredAt else input.arrivedAt,
            arrivalAtCapture = input.arrivalAtCapture && permit.anchorUncertaintyMillis != null,
            anchorUncertaintyMillis = permit.anchorUncertaintyMillis ?: 0,
        ).also(InboundReceipt::validate)
        val proof = JSONObject().put("signedPermit", permit.signature).put("anchorId", permit.id)
            .put("elapsedMillis", elapsed).put("bootMarker", permit.anchor.boot)
        val fields = listOf(
            "mf-inventory-inbound-v$version", version, eventId, "inventory_inbound", employeeId, permit.deviceId, occurredAt,
            permit.signature, permit.id, elapsed, permit.anchor.boot, actionId,
        ) + recorded.fields(version)
        val original = JSONObject().put("envelopeVersion", version).put("eventId", eventId).put("type", "inventory_inbound")
            .put("authorId", employeeId).put("deviceId", permit.deviceId).put("occurredAt", occurredAt)
            .put("physicalActionId", actionId).put("offlineProof", proof).put("dependencies", JSONArray())
            .put("files", JSONArray()).put("payload", recorded.json(version))
            .put("deviceSignature", DeviceIdentity.signBytes(permit.deviceId, fields.joinToString("\u0000").toByteArray()))
        val raw = original.toString()
        require(raw.fitsSyncEnvelope()) {
            "Поступление не сохранено. Размер превышает 48 КиБ. Сократите текст характеристик или описания упаковок."
        }
        val dao = db.drafts()
        dao.append(DraftOriginal(eventId, raw))
        dao.queue(DraftOutbox(eventId, "local", "pending"))
    } }
}

@Composable
internal fun <T> InventoryChoice(label: String, value: T?, choices: List<T>, busy: Boolean, caption: (T) -> String, select: (T) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        OutlinedButton(enabled = !busy, onClick = { open = true }) { Text(value?.let(caption) ?: label) }
        DropdownMenu(open, { open = false }) {
            choices.forEach { entry ->
                DropdownMenuItem(text = { Text(caption(entry)) }, onClick = { select(entry); open = false })
            }
        }
    }
}

@Composable
internal fun InventoryScreen(
    snapshot: InventorySnapshot, pending: Boolean, items: List<CatalogItem>, inbound: List<PendingInbound>, canRecord: Boolean,
    busy: Boolean, recoveryNotice: String?, model: FoundationModel,
) {
    var actionId by remember { mutableStateOf<String?>(null) }
    var documents by remember { mutableStateOf<String?>(null) }
    Text("Склад", style = MaterialTheme.typography.titleLarge)
    Text("Подтверждённый склад на ${snapshot.asOf}")
    if (canRecord && actionId == null && items.isNotEmpty() && snapshot.locations.isNotEmpty()) {
        Button(enabled = !busy, onClick = { actionId = UUID.randomUUID().toString() }) { Text("Оформить поступление") }
    }
    actionId?.let { id ->
        InboundEditor(snapshot.locations, items, busy, { actionId = null }) { input ->
            model.saveInbound(id, input) { actionId = null }
        }
    }
    if (canRecord && snapshot.locations.isEmpty()) Text("Для участка ещё нет места хранения.")
    if (canRecord && items.isEmpty()) Text("Добавьте материал в номенклатуре.")
    if (inbound.isNotEmpty()) {
        HorizontalDivider()
        Text("Поступления в очереди", style = MaterialTheme.typography.titleMedium)
        inbound.forEach {
            Text("${it.receipt.lotNumber} · ${it.receipt.quantity} · ${it.receipt.packaging.size} уп.")
            Text(when (it.status.processing) {
                "conflict", "rejected" -> when (it.status.reasonCode) {
                    "envelope_too_large" -> "Превышен размер 48 КиБ. Оригинал сохранён. Требуется разбор."
                    "invalid_request" -> "Сервер отклонил формат поступления. Оригинал сохранён. Требуется разбор."
                    else -> "Требуется разбор · ${it.status.reasonCode.orEmpty()}"
                }
                "received" -> "Получено сервером. Ожидает подтверждения."
                else -> "Ожидает синхронизации"
            })
            Text("ID поступления ${it.actionId}")
        }
    }
    if (canRecord) {
        OutlinedButton(enabled = !busy, onClick = model::restorePrivateBackups) { Text("Восстановить мои резервные копии") }
        recoveryNotice?.let { Text(it) }
    }
    OutlinedButton(enabled = !busy, onClick = model::refresh) { Text("Обновить склад") }
    HorizontalDivider()
    Text("Остатки по упаковкам", style = MaterialTheme.typography.titleMedium)
    if (pending) Text("Проверяем доступность остатков по Wi-Fi.")
    else if (snapshot.positions.isEmpty()) Text("Подтверждённых остатков пока нет")
    else snapshot.positions.forEach { row ->
        Text("${row.getString("sku")} · ${row.getString("lotNumber")} · ${row.getString("packageCode")} · ${row.getString("locationCode")}")
        Text("Физически ${row.getString("physicalQuantity")} · Доступно ${row.getString("availableQuantity")} ${row.getString("unit")}")
        val reason = row.opt("qualityReason") as? String
        when {
            reason != null -> Text(qualityReasonLabel(reason))
            row.getString("qualityState") == "unknown" -> Text("Ожидает входного ОТК")
            row.getString("qualityState") == "restricted" -> Text("Выдача заблокирована")
        }
    }
    HorizontalDivider()
    Text("Последние движения", style = MaterialTheme.typography.titleMedium)
    documents?.let { caseId -> key(caseId) {
        OriginalControls(caseId, canRecord, busy, model::qualityAction)
        TextButton(enabled = !busy, onClick = { documents = null }) { Text("Закрыть документы") }
    } }
    snapshot.movements.forEach { row ->
        Text("${row.getString("arrivedAt")} · Поступление · ${row.getString("packageCode")} · ${row.getString("quantity")}")
        row.optJSONArray("supplierCharacteristics")?.objects()?.forEach { fact ->
            val value = if (fact.isNull("value")) "Нет значения" else fact.getString("value")
            Text("${fact.getString("name")} · $value ${fact.optString("unit")}")
        }
        if (!row.isNull("incomingCaseId")) TextButton(enabled = !busy, onClick = { documents = row.getString("incomingCaseId") }) {
            Text("Документы поступления")
        }
    }
}

@Composable
private fun InboundEditor(
    locations: List<StorageLocation>, items: List<CatalogItem>, busy: Boolean, close: () -> Unit, save: (InboundReceipt) -> Unit,
) {
    var location by remember { mutableStateOf<StorageLocation?>(locations.singleOrNull()) }
    var item by remember { mutableStateOf<CatalogItem?>(items.singleOrNull()) }
    var lotNumber by remember { mutableStateOf("") }
    var supplier by remember { mutableStateOf("") }
    var supplierLot by remember { mutableStateOf("") }
    var manufacturer by remember { mutableStateOf("") }
    var arrived by remember { mutableStateOf("") }
    var manufactured by remember { mutableStateOf("") }
    var expires by remember { mutableStateOf("") }
    var facts by remember { mutableStateOf(emptyList<SupplierCharacteristic>()) }
    var packages by remember { mutableStateOf(listOf(InboundPackage(UUID.randomUUID().toString()))) }
    val ids = remember { UUID.randomUUID().toString() to UUID.randomUUID().toString() }
    var error by remember { mutableStateOf(false) }
    InventoryChoice("Выберите материал", item, items, busy, { "${it.sku} · ${it.name}" }) { item = it }
    InventoryChoice("Выберите место хранения", location, locations, busy, StorageLocation::code) { location = it }
    OutlinedTextField(lotNumber, { lotNumber = it }, enabled = !busy, label = { Text("Номер партии производителя") }, modifier = Modifier.fillMaxWidth())
    OutlinedTextField(supplier, { supplier = it }, enabled = !busy, label = { Text("Поставщик") }, modifier = Modifier.fillMaxWidth())
    OutlinedTextField(supplierLot, { supplierLot = it }, enabled = !busy, label = { Text("Номер в документах поставщика") }, modifier = Modifier.fillMaxWidth())
    OutlinedTextField(manufacturer, { manufacturer = it }, enabled = !busy, label = { Text("Производитель, если отличается от поставщика") }, modifier = Modifier.fillMaxWidth())
    OutlinedTextField(arrived, { arrived = it }, enabled = !busy, label = { Text("Время предыдущего прихода (UTC)") }, modifier = Modifier.fillMaxWidth())
    OutlinedTextField(manufactured, { manufactured = it }, enabled = !busy, label = { Text("Изготовлено (ГГГГ-ММ-ДД)") }, modifier = Modifier.fillMaxWidth())
    OutlinedTextField(expires, { expires = it }, enabled = !busy, label = { Text("Срок годности (ГГГГ-ММ-ДД)") }, modifier = Modifier.fillMaxWidth())
    Text("Для текущего прихода оставьте время пустым. Обязательность контроля определит сервер.")
    facts.forEachIndexed { index, fact ->
        fun update(value: SupplierCharacteristic) { facts = facts.toMutableList().also { it[index] = value } }
        OutlinedTextField(fact.name, { update(fact.copy(name = it)) }, enabled = !busy,
            label = { Text("Характеристика поставщика") }, modifier = Modifier.fillMaxWidth())
        OutlinedTextField(fact.value.orEmpty(), { update(fact.copy(value = it)) }, enabled = !busy,
            label = { Text("Значение поставщика") }, modifier = Modifier.fillMaxWidth())
        OutlinedTextField(fact.unit.orEmpty(), { update(fact.copy(unit = it)) }, enabled = !busy,
            label = { Text("Единица характеристики") }, modifier = Modifier.fillMaxWidth())
        TextButton(enabled = !busy, onClick = { facts = facts.toMutableList().also { it.removeAt(index) } }) { Text("Убрать характеристику") }
    }
    if (facts.size < 40) TextButton(enabled = !busy, onClick = { facts = facts + SupplierCharacteristic("", null, null) }) {
        Text("Добавить характеристику поставщика")
    }
    packages.forEachIndexed { index, row ->
        HorizontalDivider()
        Text("Упаковка ${index + 1}")
        fun update(next: InboundPackage) { packages = packages.map { if (it.handlingUnitId == next.handlingUnitId) next else it } }
        OutlinedTextField(row.code, { update(row.copy(code = it)) }, enabled = !busy, label = { Text("Код упаковки") }, modifier = Modifier.fillMaxWidth())
        OutlinedTextField(row.kind, { update(row.copy(kind = it)) }, enabled = !busy, label = { Text("Вид упаковки") }, modifier = Modifier.fillMaxWidth())
        OutlinedTextField(row.quantity, { update(row.copy(quantity = it)) }, enabled = !busy,
            label = { Text(listOfNotNull("Количество", item?.unit).joinToString(" · ")) }, modifier = Modifier.fillMaxWidth())
        if (packages.size > 1) TextButton(enabled = !busy, onClick = { packages = packages.filter { it.handlingUnitId != row.handlingUnitId } }) {
            Text("Убрать упаковку")
        }
    }
    if (packages.size < 40) TextButton(enabled = !busy, onClick = { packages = packages + InboundPackage(UUID.randomUUID().toString()) }) {
        Text("Добавить упаковку")
    }
    if (error) Text("Проверьте обязательные поля, даты и количества упаковок", color = MaterialTheme.colorScheme.error)
    Button(enabled = !busy, onClick = {
        val input = runCatching {
            val normalized = packages.map {
                val quantity = it.quantity.trim().replace(',', '.')
                require(quantityPattern.matches(quantity))
                it.copy(code = it.code.trim(), kind = it.kind.trim(), quantity = BigDecimal(quantity).stripTrailingZeros().toPlainString())
            }
            val expiry = expires.trim().takeIf(String::isNotEmpty)?.let { LocalDate.parse(it).plusDays(1).toString() + "T00:00:00Z" }
            InboundReceipt(ids.first, ids.second, requireNotNull(item).itemId, lotNumber.trim(), supplierLot.trim().ifBlank { null },
                manufacturer.trim().takeIf(String::isNotEmpty), supplier.trim(), requireNotNull(location).locationId,
                normalized.sumOf { it.quantity.toBigDecimal() }.stripTrailingZeros().toPlainString(), true,
                arrived.trim().takeIf(String::isNotEmpty)?.let { Instant.parse(it).toString() } ?: Instant.now().toString(),
                manufactured.trim().takeIf(String::isNotEmpty), expiry, normalized, arrivalAtCapture = arrived.isBlank(),
                supplierCharacteristics = facts.map {
                    SupplierCharacteristic(it.name.trim(), it.unit?.trim()?.ifBlank { null }, it.value?.trim()?.ifBlank { null })
                })
                .also(InboundReceipt::validate)
        }.getOrNull()
        error = input == null
        input?.let(save)
    }) { Text("Сохранить поступление") }
    TextButton(enabled = !busy, onClick = close) { Text("Закрыть редактор") }
}
