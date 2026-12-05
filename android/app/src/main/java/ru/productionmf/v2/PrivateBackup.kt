package ru.productionmf.v2

import androidx.room.withTransaction
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.security.MessageDigest
import java.time.Instant

private const val backupPath = "/sync/private-backups"

internal fun sourceChecksum(value: String): String = MessageDigest.getInstance("SHA-256").digest(value.toByteArray())
    .joinToString("") { "%02x".format(it) }

internal fun backupChecksum(source: String, originals: List<String>, queue: List<Pair<String, String>>): String {
    require(originals.size == queue.size)
    val fields = mutableListOf("mf-private-backup-v1", source, originals.size.toString())
    originals.forEachIndexed { index, original ->
        val (id, state) = queue[index]
        fields.addAll(listOf(id, state, sourceChecksum(original)))
    }
    fields.add("0") // C1.2 draft events have no original-file references.
    return sourceChecksum(fields.joinToString("\u0000"))
}

internal class PrivateBackup(
    private val api: WifiApi, private val settings: ServerSettings, private val session: String,
) {
    suspend fun upload(store: ProfileStore) {
        for (original in store.use { it.drafts().awaitingBackup(15) }) {
            val event = JSONObject(original.original)
            require(event.getString("authorId") == store.employeeId && event.getString("deviceId") == settings.deviceId)
            require(event.getString("eventId") == original.eventId && event.getJSONArray("files").length() == 0)
            val queue = JSONObject().put("eventId", original.eventId).put("state", "pending")
            val sum = backupChecksum(settings.deviceId, listOf(original.original), listOf(original.eventId to "pending"))
            val body = JSONObject().put("formatVersion", 1).put("sourceDeviceId", settings.deviceId)
                .put("events", JSONArray(listOf(event))).put("originals", JSONArray(listOf(original.original)))
                .put("queue", JSONArray(listOf(queue))).put("files", JSONArray()).put("manifestSha256", sum)
            val receipt = try {
                api.request(settings.origin, "$backupPath/${original.eventId}", "PUT", body, session)
            } catch (error: IOException) {
                if (error is ApiRejected && error.status == 409) continue
                return
            }
            require(receipt.get("backupId") == original.eventId && receipt.get("manifestSha256") == sum &&
                receipt.whole("formatVersion") == 1L)
            if (receipt.get("status") == "verified") {
                store.use { it.drafts().markBackedUp(original.eventId, original.eventId) }
            } else {
                require(receipt.get("status") == "pending_files")
            }
        }
    }

    suspend fun restore(store: ProfileStore): RestoreResult {
        api.confirm(settings)
        var next: String? = null
        var result = RestoreResult()
        do {
            val previous = next
            val page = api.request(settings.origin, backupPath + (previous?.let { "?after=$it" } ?: ""), token = session)
            for (item in page.getJSONArray("items").objects()) {
                val id = item.get("backupId") as String
                require(validUuid(id))
                when (item.get("status")) {
                    "pending_files" -> result += RestoreResult(incomplete = 1)
                    "verified" -> {
                        val archive = try {
                            api.request(settings.origin, "$backupPath/$id", token = session)
                        } catch (error: ApiRejected) {
                            if (error.code != "checksum_mismatch" && error.code != "file_required") throw error
                            result += RestoreResult(unavailable = 1)
                            continue
                        }
                        require(item.get("manifestSha256") == archive.get("manifestSha256"))
                        result += store.mergeBackup(id, archive, settings.deviceId)
                    }
                    else -> error("Неизвестный статус копии")
                }
            }
            next = if (page.isNull("next")) null else (page.get("next") as String).also {
                require(validUuid(it) && (previous == null || it > previous))
            }
        } while (next != null)
        return result
    }
}

internal data class RestoreResult(
    val added: Int = 0, val conflicts: Int = 0, val incomplete: Int = 0, val unavailable: Int = 0,
) {
    operator fun plus(other: RestoreResult) = RestoreResult(
        added + other.added, conflicts + other.conflicts, incomplete + other.incomplete, unavailable + other.unavailable,
    )
}

internal suspend fun ProfileStore.mergeBackup(id: String, archive: JSONObject, destination: String): RestoreResult {
    val source = archive.get("sourceDeviceId") as String
    val ticket = archive.get("deliveryTicket") as String
    require(validUuid(source) && ticket.matches(Regex("[A-Za-z0-9_.-]{20,2048}")) &&
        archive.whole("formatVersion") == 1L && archive.getJSONArray("files").length() == 0)
    val array = archive.getJSONArray("originals")
    val originals = List(array.length()) { array.get(it) as String }
    val queue = archive.getJSONArray("queue").objects().map { (it.get("eventId") as String) to (it.get("state") as String) }
    require(originals.size in 1..25 && queue.map { it.first }.distinct().size == originals.size &&
        archive.get("manifestSha256") == backupChecksum(source, originals, queue))
    val changes = originals.mapIndexed { index, raw ->
        val event = JSONObject(raw)
        val eventId = event.get("eventId") as String
        val payload = event.getJSONObject("payload")
        val occurred = event.get("occurredAt") as String
        val dependencies = event.getJSONArray("dependencies")
        val version = event.whole("envelopeVersion")
        val supported = when (event.getString("type")) {
            "draft_saved" -> version == if (payload.getJSONObject("spec").has("orderPlan")) orderDraftEnvelope.toLong() else 1L
            "inventory_inbound" -> version in 1L..2L
            else -> false
        }
        require(supported &&
            event.get("deviceId") == source && event.get("authorId") == employeeId && eventId == queue[index].first &&
            validUuid(eventId) && event.getJSONArray("files").length() == 0 &&
            event.getString("deviceSignature").isNotBlank() && event.getJSONObject("offlineProof").getString("signedPermit").isNotBlank())
        Instant.parse(occurred)
        val draft = when (event.get("type")) {
            "draft_saved" -> {
                val draftId = payload.get("draftId") as String
                val baseRevision = payload.whole("baseRevision")
                require(validUuid(draftId) && baseRevision in 0 until Int.MAX_VALUE && dependencies.length() <= 1)
                val spec = DraftSpec.from(payload.getJSONObject("spec")).json().toString()
                LocalDraft(draftId, eventId, baseRevision.toInt() + 1, occurred, spec)
            }
            "inventory_inbound" -> {
                require(dependencies.length() == 0 && validUuid(event.getString("physicalActionId")))
                InboundReceipt.from(payload)
                null
            }
            else -> error("Неизвестный тип оригинала")
        }
        Triple(DraftOriginal(eventId, raw), draft,
            if (dependencies.length() == 0) null else (dependencies.get(0) as String).also { require(validUuid(it)) })
    }
    return use { db ->
        db.withTransaction {
            val dao = db.drafts()
            var result = RestoreResult()
            val deliveryTicket = ticket.takeUnless { source == destination }
            for ((original, draft, dependency) in changes) {
                val existing = dao.original(original.eventId)
                if (existing != null) {
                    if (existing.original == original.original) dao.markBackedUp(original.eventId, id, deliveryTicket)
                    else {
                        dao.saveVariant(RestoreVariant(original.eventId, sourceChecksum(original.original), original.original, id))
                        result += RestoreResult(conflicts = 1)
                    }
                    continue
                }
                dao.append(original)
                dao.queue(DraftOutbox(original.eventId, "queued", "pending", id, deliveryTicket))
                if (draft == null) {
                    result += RestoreResult(added = 1)
                    continue
                }
                val local = dao.local(draft.id)
                val higherRestoredRevision = local != null && draft.revision > local.revision &&
                    dao.outbox(local.eventId)?.restoreTicket != null &&
                    dao.original(local.eventId)?.let { JSONObject(it.original).optString("deviceId") } == source
                if (local == null || higherRestoredRevision || (local.eventId == dependency && local.revision + 1 == draft.revision)) {
                    dao.saveLocal(draft)
                    result += RestoreResult(added = 1)
                } else {
                    result += RestoreResult(added = 1, conflicts = 1)
                }
            }
            result
        }
    }
}
