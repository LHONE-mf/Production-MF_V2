package ru.productionmf.v2

import androidx.room.Dao
import androidx.room.Entity
import androidx.room.Index
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.withTransaction
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.util.UUID

@Entity(tableName = "local_drafts")
data class LocalDraft(
    @PrimaryKey val id: String, val eventId: String, val revision: Int, val updatedAt: String, val spec: String,
)

@Entity(tableName = "draft_originals", indices = [Index(value = ["eventId"], unique = true)])
data class DraftOriginal(
    val eventId: String, val original: String, @PrimaryKey(autoGenerate = true) val ordinal: Long = 0,
)

@Entity(tableName = "draft_outbox")
data class DraftOutbox(
    @PrimaryKey val eventId: String, val delivery: String, val processing: String,
    val backupId: String? = null, val restoreTicket: String? = null, val reasonCode: String? = null,
)

@Entity(tableName = "restore_variants", primaryKeys = ["eventId", "sha256"])
data class RestoreVariant(val eventId: String, val sha256: String, val original: String, val backupId: String)

@Entity(tableName = "confirmed_drafts")
data class ConfirmedDraft(@PrimaryKey val id: String, val revision: Int, val json: String)

@Entity(tableName = "sync_cursors")
data class LocalCursor(@PrimaryKey val stream: String, val cursor: String)

// These two envelopes require the original author's active session, including for retries.
private const val reserveFilter = """(original GLOB '*"type":"material_consumed"*'
    OR original GLOB '*"type":"reserve_reconciled"*')"""

@Dao
interface DraftDao {
    @Query("SELECT * FROM draft_originals WHERE $reserveFilter ORDER BY ordinal DESC")
    suspend fun reserveOriginals(): List<DraftOriginal>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun saveLocal(draft: LocalDraft)

    @Insert
    suspend fun append(original: DraftOriginal)

    @Insert
    suspend fun queue(outbox: DraftOutbox)

    @Query("UPDATE draft_outbox SET delivery = 'queued' WHERE delivery = 'local'")
    suspend fun markQueued()

    @Query("UPDATE draft_outbox SET delivery = COALESCE(:delivery, delivery), processing = :processing, reasonCode = :reason WHERE eventId = :id")
    suspend fun status(id: String, delivery: String?, processing: String, reason: String? = null)

    @Query("""SELECT e.* FROM draft_originals e JOIN draft_outbox o ON o.eventId = e.eventId
        WHERE o.processing IN ('pending', 'received', 'waiting_dependency') AND e.ordinal > :after
        AND (:waiting IS NULL OR (o.processing = 'waiting_dependency') = :waiting)
        ORDER BY (o.processing = 'waiting_dependency'), e.ordinal LIMIT :limit""")
    suspend fun pending(limit: Int, after: Long = 0, waiting: Boolean? = null): List<DraftOriginal>

    @Query("""SELECT e.* FROM draft_originals e JOIN draft_outbox o ON o.eventId=e.eventId
        WHERE o.processing <> 'applied' ORDER BY e.ordinal""")
    suspend fun outstanding(): List<DraftOriginal>

    @Query("""SELECT COUNT(*) FROM draft_outbox JOIN draft_originals USING(eventId)
        WHERE processing IN ('pending', 'received', 'waiting_dependency') AND NOT $reserveFilter""")
    suspend fun backgroundPending(): Int

    @Query("SELECT COUNT(*) FROM draft_outbox WHERE delivery IN ('local', 'queued')")
    suspend fun awaitingDelivery(): Int

    @Query("SELECT COUNT(*) FROM draft_outbox WHERE processing IN ('pending', 'received', 'waiting_dependency')")
    suspend fun pendingCount(): Int

    @Query("SELECT e.* FROM draft_originals e JOIN draft_outbox o ON o.eventId=e.eventId WHERE o.backupId IS NULL AND NOT $reserveFilter ORDER BY e.ordinal LIMIT :limit")
    suspend fun awaitingBackup(limit: Int): List<DraftOriginal>

    @Query("UPDATE draft_outbox SET backupId = :backupId, restoreTicket = COALESCE(:ticket,restoreTicket) WHERE eventId = :id")
    suspend fun markBackedUp(id: String, backupId: String, ticket: String? = null)

    @Query("SELECT * FROM draft_originals WHERE eventId = :id")
    suspend fun original(id: String): DraftOriginal?

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun saveVariant(variant: RestoreVariant)

    @Query("SELECT * FROM local_drafts WHERE id = :id")
    suspend fun local(id: String): LocalDraft?

    @Query("SELECT * FROM local_drafts")
    suspend fun local(): List<LocalDraft>

    @Query("SELECT * FROM draft_outbox WHERE eventId = :id")
    suspend fun outbox(id: String): DraftOutbox?

    @Query("SELECT * FROM confirmed_drafts")
    suspend fun confirmed(): List<ConfirmedDraft>

    @Query("SELECT * FROM confirmed_drafts WHERE id = :id")
    suspend fun confirmed(id: String): ConfirmedDraft?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun saveConfirmed(draft: ConfirmedDraft)

    @Query("DELETE FROM confirmed_drafts")
    suspend fun clearConfirmed()

    @Query("SELECT cursor FROM sync_cursors WHERE stream = :stream")
    suspend fun cursor(stream: String): String?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun cursor(cursor: LocalCursor)
}

data class DraftSpec(
    val title: String, val description: String, val parameters: JSONObject? = null,
    val proposedItems: List<CatalogItem>? = null, val orderPlan: String? = null,
) {
    fun json(): JSONObject = JSONObject().put("title", title).put("description", description).apply {
        parameters?.let { put("projectParameters", it) }
        proposedItems?.let { put("proposedItems", JSONArray(it.map(CatalogItem::json))) }
        orderPlan?.let { put("orderPlan", JSONObject(it)) }
    }

    fun validate() {
        require(title.codePointCount(0, title.length) <= 160 && description.codePointCount(0, description.length) <= 4000 &&
            '\u0000' !in title && '\u0000' !in description &&
            Charsets.UTF_8.newEncoder().canEncode(title) && Charsets.UTF_8.newEncoder().canEncode(description)) { "Проверьте длину и символы черновика" }
        parameters?.let {
            require(it.get("version") == 1 && it.keys().asSequence().all { key -> key in setOf("version", "projectCode", "notes") })
            for ((key, maximum) in listOf("projectCode" to 120, "notes" to 500)) {
                if (it.has(key)) {
                    val value = it.get(key) as String
                    require(value.codePointCount(0, value.length) <= maximum && '\u0000' !in value && Charsets.UTF_8.newEncoder().canEncode(value))
                }
            }
        }
        orderPlan?.let {
            val parsed = JSONObject(it)
            validateOrderDraftWire(parsed)
            require(it.toByteArray().size <= 38_000 && it == canonicalOrderPlan(parsed)) { "Проверьте размер и формат плана" }
        }
        proposedItems?.let { items ->
            require(items.size <= 16 && items.all(CatalogItem::valid) &&
                items.map { it.itemId.lowercase() }.distinct().size == items.size &&
                items.map { it.sku.trim().lowercase() }.distinct().size == items.size) {
                "Проверьте артикулы и количество позиций черновика"
            }
        }
    }

    companion object {
        fun from(json: JSONObject) = DraftSpec(
            json.get("title") as String, json.get("description") as String,
            if (json.has("projectParameters")) json.getJSONObject("projectParameters") else null,
            if (json.has("proposedItems")) json.getJSONArray("proposedItems").objects().map(CatalogItem::from) else null,
            json.optJSONObject("orderPlan")?.let(::canonicalOrderPlan),
        ).also { it.validate() }
    }
}

data class DraftVersion(val id: String, val revision: Int, val updatedAt: String, val spec: DraftSpec)
// POST /sync/events limits the entire UTF-8 body, including proof and signature.
internal fun String.fitsSyncEnvelope() = toByteArray(Charsets.UTF_8).size <= 48 * 1024

data class DraftView(val version: DraftVersion, val outbox: DraftOutbox?, val server: DraftVersion? = null) {
    val status: String get() = when (outbox?.processing) {
        "applied", null -> "Подтверждено сервером"
        "conflict" -> if (outbox.reasonCode == "dependency_failed") "Не применена предыдущая правка" else "Конфликт"
        "rejected" -> if (outbox.reasonCode == "envelope_too_large") {
            "Размер подписанного события превышает 48 КиБ. Оригинал сохранён. Требуется разбор."
        } else "Отклонено сервером"
        "waiting_dependency" -> "Получено сервером · ожидает предыдущую правку"
        else -> when (outbox?.delivery) {
            "received" -> "Получено сервером"
            "queued" -> "Ожидает отправки"
            else -> "Сохранено локально"
        }
    }

    val blocked: Boolean get() = outbox?.processing in setOf("conflict", "rejected")
    val dependency: String? get() = outbox?.takeUnless { it.processing == "applied" || blocked }?.eventId
}

internal fun validUuid(value: String) = Regex("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}").matches(value)
internal fun JSONArray.objects() = List(length()) { getJSONObject(it) }
internal fun JSONObject.whole(key: String): Long = when (val value = get(key)) {
    is Int -> value.toLong()
    is Long -> value
    else -> error("Ожидается целое число")
}

internal fun confirmedDraft(json: JSONObject, authorId: String): ConfirmedDraft {
    val id = json.get("draftId") as String
    require(validUuid(id) && json.get("ownerId") == authorId)
    val revision = json.whole("revision")
    require(revision in 1..Int.MAX_VALUE.toLong())
    Instant.parse(json.get("updatedAt") as String)
    DraftSpec.from(json.getJSONObject("spec"))
    return ConfirmedDraft(id, revision.toInt(), json.toString())
}

private fun ConfirmedDraft.version(): DraftVersion {
    val data = JSONObject(json)
    return DraftVersion(id, revision, data.getString("updatedAt"), DraftSpec.from(data.getJSONObject("spec")))
}

internal suspend fun ProfileStore.draftViews() = use { db ->
    db.withTransaction {
        val dao = db.drafts()
        val confirmed = dao.confirmed().associate { it.id to it.version() }.toMutableMap()
        val local = dao.local().map { saved ->
            val server = confirmed.remove(saved.id)
            val status = checkNotNull(dao.outbox(saved.eventId))
            val version = DraftVersion(saved.id, saved.revision, saved.updatedAt, DraftSpec.from(JSONObject(saved.spec)))
            if (server != null && status.processing == "applied" && server.revision >= version.revision) {
                DraftView(server, status.takeIf { server.revision == version.revision })
            } else DraftView(version, status, server)
        }
        (local + confirmed.values.map { DraftView(it, null) }).sortedByDescending { Instant.parse(it.version.updatedAt) }
    }
}

internal data class DraftEdit(val id: String, val base: Int, val dependency: String?, val spec: DraftSpec)

internal suspend fun ProfileStore.saveDraft(edit: DraftEdit, permit: OfflinePermit, clock: () -> PermitClock) {
    require(permit.canWrite && permit.author == employeeId)
    edit.spec.validate()
    require(validUuid(edit.id) && edit.base in 0 until Int.MAX_VALUE)
    use { db ->
        db.withTransaction {
            val currentTime = permit.time(clock()) ?: throw IllegalArgumentException("Подтвердите допуск по Wi-Fi")
            val eventId = UUID.randomUUID().toString()
            val occurredAt = Instant.ofEpochMilli(permit.issuedAt + currentTime).toString()
            val spec = edit.spec.json()
            val proof = JSONObject().put("signedPermit", permit.signature).put("anchorId", permit.id)
                .put("elapsedMillis", currentTime).put("bootMarker", permit.anchor.boot)
            val envelope = if (edit.spec.orderPlan == null) 1 else orderDraftEnvelope
            val original = JSONObject().put("envelopeVersion", envelope).put("eventId", eventId).put("type", "draft_saved")
                .put("authorId", employeeId).put("deviceId", permit.deviceId).put("occurredAt", occurredAt)
                .put("offlineProof", proof).put("dependencies", JSONArray(listOfNotNull(edit.dependency)))
                .put("files", JSONArray()).put("payload", JSONObject().put("draftId", edit.id).put("baseRevision", edit.base).put("spec", spec))
            val parameters = edit.spec.parameters
            val fields = mutableListOf(
                "mf-draft-event-v$envelope", envelope, eventId, "draft_saved", employeeId, permit.deviceId, occurredAt,
                permit.signature, permit.id, currentTime, permit.anchor.boot, edit.dependency.orEmpty(),
                edit.id, edit.base, edit.spec.title, edit.spec.description, parameters?.getInt("version") ?: "",
                if (parameters?.has("projectCode") == true) "1" else "0", parameters?.optString("projectCode").orEmpty(),
                if (parameters?.has("notes") == true) "1" else "0", parameters?.optString("notes").orEmpty(),
            )
            edit.spec.proposedItems?.let { items ->
                fields.add("proposedItems")
                fields.add(items.size)
                items.forEach { fields.addAll(it.fields()) }
            }
            edit.spec.orderPlan?.let { fields.addAll(listOf("orderPlan", it)) }
            val signed = fields.joinToString("\u0000").toByteArray(Charsets.UTF_8)
            original.put("deviceSignature", DeviceIdentity.signBytes(permit.deviceId, signed))
            val raw = original.toString()
            require(raw.fitsSyncEnvelope()) { "Сократите план черновика" }
            val dao = db.drafts()
            dao.append(DraftOriginal(eventId, raw))
            dao.saveLocal(LocalDraft(edit.id, eventId, edit.base + 1, occurredAt, spec.toString()))
            dao.queue(DraftOutbox(eventId, "local", "pending"))
        }
    }
}
