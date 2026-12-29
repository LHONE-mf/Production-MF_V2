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

private suspend fun pendingEvents(context: Context, vault: Vault, scope: String) = profileLock(scope).withLock {
    val path = context.getDatabasePath("profile-$scope.db")
    val key = vault.existingPassphrase(scope)
    try {
        // Room may create or migrate a file. Never invoke default corruption recovery here either.
        SQLiteDatabase.openDatabase(path.path, key, null, SQLiteDatabase.OPEN_READONLY,
            { _, failure -> throw failure }, null).use { db ->
            check(db.version == 3)
            db.query("""
                SELECT o.eventId FROM draft_outbox o LEFT JOIN draft_originals e USING(eventId)
                WHERE o.delivery <> 'received' OR e.eventId IS NULL
                UNION SELECT eventId FROM draft_originals WHERE eventId NOT IN (SELECT eventId FROM draft_outbox)
                UNION SELECT eventId FROM local_drafts WHERE eventId NOT IN (SELECT eventId FROM draft_originals)
                UNION SELECT eventId FROM restore_variants
            """.trimIndent()).use { rows ->
                buildList { while (rows.moveToNext()) add(rows.getString(0)) }
            }
        }
    } finally {
        key.fill(0)
    }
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
        val queues = profiles.associateWith { pendingEvents(context, vault, it) }
        val files = checkNotNull(context.noBackupFilesDir.listFiles()).filter {
            it.extension == "upload" || it.extension == "tmp"
        }.toMutableSet()

        // Only the active employee's session may be used for these reads.
        failure = UpdateDeferral.Files
        val source = uploadSource(role)
        val owner = source?.let { uploadOwner(settings, author, it) }
        for ((id, caseId) in vault.updateUploads(owner)) {
            check(validUuid(caseId))
            val uploads = OriginalUploads(context, settings, author, checkNotNull(source), caseId)
            val verified = uploads.verifiedUpload(id, get) ?: return@withContext UpdateDeferral.Files
            check(files.remove(verified))
        }
        if (files.isNotEmpty()) return@withContext UpdateDeferral.Files
        if (vault.hasUnresolvedCommands()) return@withContext UpdateDeferral.Inventory

        failure = UpdateDeferral.Queue
        if (queues.any { (scope, ids) -> scope != active && ids.isNotEmpty() }) return@withContext UpdateDeferral.Queue
        for (id in queues.getValue(active)) {
            check(validUuid(id))
            val receipt = get("/sync/events/$id")
            check(receipt.get("eventId") == id && receipt.get("deliveryStatus") == "received" &&
                receipt.whole("revision") > 0)
            Instant.parse(receipt.getString("receivedAt"))
        }
        // GET does not bind the event bytes. Neither a replay nor an empty outbox is device-wide proof.
        UpdateDeferral.Receipt
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: WifiUnavailable) {
        UpdateDeferral.Wifi
    } catch (_: Exception) {
        failure
    }
}
