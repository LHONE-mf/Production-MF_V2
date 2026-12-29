package ru.productionmf.v2

import android.content.Context
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import net.zetetic.database.sqlcipher.SQLiteDatabase
import org.json.JSONObject
import java.time.Instant

// A diagnostic snapshot only. No result can authorize installation.
internal enum class UpdateDeferral(val reason: String) {
    Wifi("Нужна доступная сеть Wi-Fi."),
    Inventory("Не удалось проверить все локальные данные устройства."),
    Queue("Получение всех событий очереди не подтверждено."),
    Files("Получение всех исходных файлов не подтверждено."),
    Receipt("Нет полного подтверждения сервера для этого устройства."),
}

private suspend fun pendingEvents(
    context: Context, vault: Vault, scope: String, fingerprint: ((String, String) -> String)?,
) = profileLock(scope).withLock {
    val path = context.getDatabasePath("profile-$scope.db")
    val key = vault.existingPassphrase(scope)
    try {
        // Room may create or migrate a file. Never invoke default corruption recovery here either.
        SQLiteDatabase.openDatabase(path.path, key, null, SQLiteDatabase.OPEN_READONLY,
            { _, failure -> throw failure }, null).use { db ->
            check(db.version == 3)
            db.query("""
                SELECT o.eventId, ${if (fingerprint == null) "NULL" else "e.original"} FROM draft_outbox o LEFT JOIN draft_originals e USING(eventId)
                WHERE o.delivery <> 'received' OR e.eventId IS NULL
                UNION ALL SELECT eventId, NULL FROM draft_originals WHERE eventId NOT IN (SELECT eventId FROM draft_outbox)
                UNION ALL SELECT eventId, NULL FROM local_drafts WHERE eventId NOT IN (SELECT eventId FROM draft_originals)
                UNION ALL SELECT eventId, NULL FROM restore_variants
            """.trimIndent()).use { rows ->
                buildList {
                    while (rows.moveToNext()) {
                        val id = rows.getString(0)
                        val hash = if (rows.isNull(1)) null else fingerprint?.invoke(id, rows.getString(1))
                        add(id to hash)
                    }
                }
            }
        }
    } finally {
        key.fill(0)
    }
}

internal fun originalFingerprint(id: String, raw: String, author: String, device: String): String {
    val event = JSONObject(raw)
    // Only the Android writer's unambiguous representation. JSONObject alone accepts trailing input.
    check(validUuid(id) && event.toString() == raw && event.get("eventId") == id)
    check(event.get("authorId") == author && event.get("deviceId") == device)
    check((event.get("deviceSignature") as String).isNotBlank())
    return sourceChecksum(canonicalOrderPlan(event))
}

internal suspend fun updatePreflight(
    context: Context, settings: ServerSettings, author: String, role: String?,
    confirm: suspend () -> Unit, get: suspend (String) -> JSONObject,
): UpdateDeferral = withContext(Dispatchers.IO) {
    var failure = UpdateDeferral.Receipt
    try {
        confirm()
        failure = UpdateDeferral.Inventory
        val vault = Vault(context)
        val profiles = vault.updateProfiles()
        val active = sourceChecksum("${settings.scope}:$author")
        check(active in profiles)
        val databases = context.databaseList().filter { it.startsWith("profile-") && it.endsWith(".db") }
        check(databases.toSet() == profiles.map { "profile-$it.db" }.toSet())
        System.loadLibrary("sqlcipher")
        val queues = profiles.associateWith { scope ->
            if (scope != active) pendingEvents(context, vault, scope, null)
            else pendingEvents(context, vault, scope) { id, raw ->
                originalFingerprint(id, raw, author, settings.deviceId)
            }
        }

        failure = UpdateDeferral.Files
        OriginalUploads.verifyLocalFiles(context, settings, author, role, get)
        if (vault.hasUnresolvedCommands()) return@withContext UpdateDeferral.Inventory

        failure = UpdateDeferral.Queue
        if (queues.any { (scope, ids) -> scope != active && ids.isNotEmpty() }) return@withContext UpdateDeferral.Queue
        for ((id, hash) in queues.getValue(active)) {
            checkNotNull(hash)
            val receipt = get("/sync/events/$id?original=sha256")
            check(receipt.get("originalSha256") == hash)
            check(receipt.get("eventId") == id && receipt.get("deliveryStatus") == "received" &&
                receipt.whole("revision") > 0)
            Instant.parse(receipt.getString("receivedAt"))
        }
        // Individual reads cannot prove an atomic snapshot of all profiles and files.
        UpdateDeferral.Receipt
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: WifiUnavailable) {
        UpdateDeferral.Wifi
    } catch (_: Exception) {
        failure
    }
}
