package ru.productionmf.v2

import android.content.Context
import android.os.SystemClock
import android.provider.Settings
import androidx.room.withTransaction
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.util.UUID
import kotlin.math.abs

internal const val permitDay = 86_400_000L
internal data class PermitClock(val boot: String, val elapsed: Long, val wall: Long)

internal fun permitElapsed(anchor: PermitClock, now: PermitClock, duration: Long): Long? {
    val elapsed = now.elapsed - anchor.elapsed
    if (anchor.boot.isEmpty() || anchor.boot != now.boot || elapsed !in 0 until duration) return null
    return elapsed.takeIf { abs((now.wall - anchor.wall) - elapsed) <= 120_000 }
}

internal fun permitClock(context: Context) = PermitClock(
    Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT, -1).takeIf { it >= 0 }?.toString().orEmpty(),
    SystemClock.elapsedRealtime(), System.currentTimeMillis(),
)

internal class OfflinePermit private constructor(
    private val claims: JSONObject, val anchor: PermitClock, invalidated: Boolean, val anchorUncertaintyMillis: Long?,
) {
    @Volatile private var invalidated = invalidated
    val signature = claims.getString("signedPermit")
    val id = claims.getString("permitId")
    val author = claims.getString("authorId")
    val deviceId = claims.getString("deviceId")
    val issuedAt = Instant.parse(claims.getString("issuedAt")).toEpochMilli()
    private val duration = Instant.parse(claims.getString("expiresAt")).toEpochMilli() - issuedAt
    val scopeRevision = claims.whole("scopeRevision")
    val approvalEpoch = claims.whole("approvalEpoch")
    val canWrite = claims.getJSONArray("scopes").let { scopes ->
        (0 until scopes.length()).any { scopes.getString(it) == "drafts.write" }
    }
    val canInbound = claims.getJSONArray("scopes").let { scopes ->
        (0 until scopes.length()).any { scopes.getString(it) == "inventory.inbound" }
    }
    val canCaptureInbound = claims.getJSONArray("scopes").let { scopes ->
        (0 until scopes.length()).any { scopes.getString(it) == "inventory.inbound.v2" }
    }
    fun allows(scope: String) = claims.getJSONArray("scopes").let { values ->
        (0 until values.length()).any { values.getString(it) == scope }
    }
    val reserveType get() = when {
        allows("reserve.reconcile") -> "reserve_reconciled"
        allows("material.consume") -> "material_consumed"
        else -> null
    }
    val canQueue get() = canWrite || canInbound

    fun matches(access: CriticalAccess) = author == access.author && scopeRevision == access.scopeRevision &&
        approvalEpoch == access.approvalEpoch && canWrite == access.canWrite && canInbound == access.canInbound

    fun time(now: PermitClock) = if (invalidated) null else permitElapsed(anchor, now, duration)

    fun invalidate(): Boolean {
        if (invalidated) return false
        invalidated = true
        return true
    }

    fun stored() = JSONObject().put("claims", claims).put("boot", anchor.boot)
        .put("elapsed", anchor.elapsed).put("wall", anchor.wall).put("invalidated", invalidated).put("anchorUncertaintyMillis", anchorUncertaintyMillis)

    companion object {
        fun bind(settings: ServerSettings, claims: JSONObject, anchor: PermitClock, invalidated: Boolean = false,
            anchorUncertaintyMillis: Long? = null,
        ): OfflinePermit {
            val permit = OfflinePermit(claims, anchor, invalidated, anchorUncertaintyMillis)
            require(permit.deviceId == settings.deviceId && claims.getString("instanceId") == settings.instanceId &&
                claims.getString("organizationId") == settings.organizationId && claims.getString("environment") == settings.environment &&
                validUuid(permit.id) && validUuid(permit.author) && permit.signature.isNotBlank() &&
                permit.duration in 1..permitDay && claims.getString("bootMarker") == anchor.boot &&
                permit.approvalEpoch >= 0 && permit.scopeRevision >= 0)
            return permit
        }

        fun restore(settings: ServerSettings, stored: JSONObject) = bind(
            settings, stored.getJSONObject("claims"),
            PermitClock(stored.getString("boot"), stored.whole("elapsed"), stored.whole("wall")),
            stored.optBoolean("invalidated"),
            stored.optLong("anchorUncertaintyMillis", -1).takeIf { it in 1..30_000 },
        )
    }
}

internal data class CriticalAccess(
    val author: String, val profile: JSONObject, val scopeRevision: Long, val approvalEpoch: Long, val canWrite: Boolean,
    val canInbound: Boolean, val inventory: JSONObject?,
) {
    companion object {
        fun from(change: JSONObject): CriticalAccess {
            val data = change.getJSONObject("data")
            val profile = data.getJSONObject("profile")
            val employee = profile.getJSONObject("employee")
            val author = employee.get("employeeId") as String
            require(validUuid(author) && change.get("id") == author && change.get("kind") == "permission" &&
                change.get("action") == "upsert" && data.whole("scopeRevision") >= 0 && data.whole("approvalEpoch") >= 0 &&
                data.get("canWriteDrafts") == (employee.get("role") == "chief"))
            val role = profileView(profile).role
            if (data.has("assignmentIds")) {
                require(role == "operator")
                val ids = data.getJSONArray("assignmentIds")
                ids.operationIds()
                profile.put("assignmentIds", ids)
            }
            if (data.has("mixErrors")) {
                require(canReadWorkshopQueue(role))
                profile.put("mixErrors", data.getJSONArray("mixErrors"))
                profileView(profile)
            }
            val inventory = if (role in inventoryRoles && data.has("inventory")) data.getJSONObject("inventory").also {
                require(it.whole("scopeRevision") == data.whole("scopeRevision"))
                InventorySnapshot.from(it)
            } else null
            val inbound = data.optBoolean("canRecordInbound")
            require(!inbound || employee.get("role") == "warehouse")
            return CriticalAccess(author, profile, data.whole("scopeRevision"), data.whole("approvalEpoch"),
                data.get("canWriteDrafts") as Boolean, inbound, inventory)
        }
    }
}

internal fun JSONArray.operationIds(): Set<String> =
    List(length()) { get(it) as String }.toSet().also { ids ->
        require(ids.size == length() && ids.all(::validUuid))
    }

data class MixWarning(val order: String, val critical: Boolean, val permitted: Boolean) {
    val message get() = when {
        critical -> "Критическая ошибка. Безопасно остановите работу и изолируйте замес."
        permitted -> "Некритическая ошибка. Разрешён только текущий цикл."
        else -> "Ошибка версии. Дождитесь решения перед продолжением."
    }
}

data class Profile(val name: String, val role: String, val workshops: List<String>, val assignmentIds: Set<String>? = null,
    val mixErrors: Map<String, MixWarning> = emptyMap())

internal fun profileView(json: JSONObject): Profile {
    val employee = json.getJSONObject("employee")
    val name = employee.get("name") as String
    val role = employee.get("role") as String
    require(role in setOf("chief", "technologist", "supervisor", "operator", "warehouse", "qa"))
    val assignments = json.optJSONArray("assignmentIds")?.operationIds()
    val warnings = buildMap<String, MixWarning> {
        for (row in json.optJSONArray("mixErrors")?.objects().orEmpty()) {
            val operation = row.get("operationId") as String
            val order = row.get("orderId") as String
            val severity = row.get("severity") as String
            val permitted = row.get("permitted") as Boolean
            require(validUuid(operation) && validUuid(order) && operation !in this)
            require(role == "supervisor" || (role == "operator" && assignments?.contains(operation) == true))
            require(severity == "noncritical" || (severity == "critical" && !permitted))
            put(operation, MixWarning(order, severity == "critical", permitted))
        }
    }
    return Profile(name, role, json.getJSONArray("workshops").objects().map {
        require(validUuid(it.get("workshopId") as String))
        it.get("code") as String
    }, assignments, warnings)
}

internal class SyncPackage(json: JSONObject, val stream: String) {
    val cursor = json.get("cursor") as String
    val asOf = Instant.parse(json.get("asOf") as String)
    val more = json.get("hasMore") as Boolean
    val changes = json.getJSONArray("changes").objects()

    init {
        require(json.get("stream") == stream && cursor.isNotBlank() && cursor.length <= 1024)
    }

    fun access(): CriticalAccess? {
        require(stream == "critical" && !more && changes.size <= 1)
        return changes.singleOrNull()?.let(CriticalAccess::from)
    }

    fun drafts(author: String): List<ConfirmedDraft> {
        require(stream == "regular")
        return changes.map {
            val draft = confirmedDraft(it.getJSONObject("data"), author)
            require(it.get("kind") == "draft" && it.get("action") == "upsert" && it.get("id") == draft.id)
            draft
        }
    }
}

// Foreground and WorkManager share the process. Order the read through its Room commit,
// never by server timestamps. Keep event delivery, ACKs and file transfers outside the lock.
private val inventoryLock = Mutex()
internal suspend fun <T> withInventorySync(readAndCommit: suspend () -> T): T =
    inventoryLock.withLock { readAndCommit() }

internal class DraftSync(
    private val context: Context, private val api: WifiApi, private val vault: Vault, private val settings: ServerSettings,
    private val sessionToken: String, private val trace: ((String) -> Unit)? = null,
) {
    suspend fun refresh(
        known: OfflinePermit?,
        reconnected: Boolean,
        discardPermit: suspend () -> Unit,
        publishAccess: suspend (Profile, OfflinePermit?) -> Unit,
        localChanged: suspend () -> Unit,
    ) {
        if (known?.canQueue == true) {
            store(known.author).use { it.drafts().markQueued() }
            localChanged()
        }
        trace?.invoke("environment")
        confirm()
        trace?.invoke("critical-wait")
        val (access, cursor) = critical(known)
        trace?.invoke("critical-committed")
        if (known != null) {
            if (!known.matches(access)) discardPermit()
            else if (access.inventory != null || canReadWorkshopQueue(profileView(access.profile).role)) localChanged() // Renewal can lose Wi-Fi after this commit.
        }
        trace?.invoke("queue-owner")
        withContext(Dispatchers.IO) { vault.bindQueueOwner(sessionToken, access.author) }

        trace?.invoke("permit")
        val current = permit(known, access, reconnected)
        val profile = profileView(access.profile)
        publishAccess(profile, current)
        compatibility()
        ack("critical", cursor)
        if (current == null) return

        val store = store(current.author)
        val role = profile.role
        if (canReadWorkshopQueue(role)) {
            refreshView(store, current, "transferReceipts", "/sync/transfer-receipts") { transferStatuses(it) }
        }
        if (current.canQueue) {
            withContext(Dispatchers.IO) { vault.registerQueue(settings, current.author) }
            PrivateBackup(api, settings, sessionToken).upload(store)
        }
        if (current.canQueue || known?.canQueue == true || store.use { it.drafts().pendingCount() > 0 }) {
            pushDraftOriginals(store, api, settings, sessionToken.takeIf { current.canQueue || current.reserveType != null },
                reserveType = current.reserveType, changed = localChanged)
            if (role in inventoryRoles) {
                refreshInventory(store, current)
                localChanged()
            }
        }
        regular(store, cursor, current, localChanged)
        if (role in catalogRoles) refreshCatalog(store, current)
        if (role in techCardRoles) refreshCards(store, current)
        localChanged()
    }

    fun store(author: String) = ProfileStore(context, vault, settings, author)
    fun savedPermit(): OfflinePermit? = vault.activePermit(sessionToken)?.let { OfflinePermit.restore(settings, it) }

    suspend fun confirm() = api.confirm(settings)

    private suspend fun compatibility() {
        val result = try {
            api.request(settings.origin, "/sync/compatibility?clientVersion=c2.1.5", token = sessionToken)
        } catch (error: ApiRejected) {
            if (error.code != "incompatible_version") throw error
            api.request(settings.origin, "/sync/compatibility?clientVersion=c1.3", token = sessionToken)
        }
        require(result.getString("environment") == settings.environment &&
            (0 until result.getJSONArray("envelopeVersions").length()).any { result.getJSONArray("envelopeVersions").get(it) == 1 })
    }

    private suspend fun pull(stream: String, cursor: String?) = SyncPackage(api.request(settings.origin,
        "/sync/$stream" + (cursor?.let { "?cursor=$it" } ?: ""), token = sessionToken), stream)

    private suspend fun ProfileDao.saveAccess(access: CriticalAccess) {
        val confirmed = JSONObject(access.profile.toString()).put("scopeRevision", access.scopeRevision)
            .put("approvalEpoch", access.approvalEpoch)
        access.inventory?.let { confirmed.put("inventory", it) }
        get(access.author)?.let {
            val old = JSONObject(it.confirmedJson)
            require(old.optLong("scopeRevision", -1) <= access.scopeRevision &&
                old.optLong("approvalEpoch", -1) <= access.approvalEpoch)
            if (old.optLong("scopeRevision", -1) == access.scopeRevision &&
                old.optLong("approvalEpoch", -1) == access.approvalEpoch) {
                for (view in listOf("catalog", "cards", "transferReceipts")) {
                    old.optJSONObject(view)?.let { confirmed.put(view, it) }
                }
            }
        }
        save(LocalProfile(access.author, confirmed.toString()))
    }

    private suspend fun SyncPackage.confirmedAccess(): CriticalAccess {
        val access = checkNotNull(access())
        val role = profileView(access.profile).role
        if (role == "operator" && !access.profile.has("assignmentIds")) {
            // Servers before assignment hints may still support the personal queue.
            val ids = JSONArray()
            for (workshop in access.profile.getJSONArray("workshops").objects()) {
                val personal = try {
                    readPersonalOperations(api, settings, sessionToken, workshop.getString("workshopId"))
                } catch (error: ApiRejected) {
                    // A scoped not_found means access changed. Only the archived missing route is optional.
                    if (error.status != 404 || error.code.isNotEmpty()) throw error
                    return access
                }
                personal.forEach { ids.put(it) }
            }
            ids.operationIds()
            access.profile.put("assignmentIds", ids)
        }
        if (access.inventory != null || role !in inventoryRoles) return access
        // Rollback servers expose the same authorized view only through a separate HTTPS read.
        val inventory = api.request(settings.origin, "/inventory/snapshot", token = sessionToken)
        require(inventory.whole("scopeRevision") == access.scopeRevision)
        InventorySnapshot.from(inventory)
        return access.copy(inventory = inventory)
    }

    private suspend fun critical(known: OfflinePermit?) = withInventorySync {
        trace?.invoke("critical-get")
        val pkg = pull("critical", null)
        trace?.invoke("critical-validate")
        val access = pkg.confirmedAccess()
        require(known == null || known.author == access.author)
        trace?.invoke("critical-commit")
        commitCritical(access, pkg.cursor)
        access to pkg.cursor
    }

    // A queue poll can see a stop before the signal or critical pull. It can only add
    // restrictions to the same scope, never grant permission or advance the cursor.
    suspend fun rememberBlocks(permit: OfflinePermit, role: String, operations: List<QueueOperation>) {
        val blocks = operations.filter { it.mixError?.permitted == false && (role == "supervisor" || it.assignedToMe) }
        if (blocks.isEmpty()) return
        withInventorySync {
            store(permit.author).use { db ->
                val dao = db.profiles()
                val row = dao.get(permit.author) ?: return@use
                val json = JSONObject(row.confirmedJson)
                val profile = profileView(json)
                if (profile.role != role || json.getLong("scopeRevision") != permit.scopeRevision ||
                    json.getLong("approvalEpoch") != permit.approvalEpoch) return@use
                val warnings = profile.mixErrors.toMutableMap()
                for (operation in blocks) {
                    val id = operation.operationId
                    if (role == "operator" && profile.assignmentIds?.contains(id) != true) continue
                    val warning = checkNotNull(operation.mixError)
                    if (warning.critical || id !in warnings) warnings[id] = warning
                }
                if (warnings == profile.mixErrors) return@use
                json.put("mixErrors", JSONArray(warnings.map { (id, warning) ->
                    JSONObject().put("operationId", id).put("orderId", warning.order)
                        .put("severity", if (warning.critical) "critical" else "noncritical")
                        .put("permitted", warning.permitted)
                }))
                dao.save(row.copy(confirmedJson = json.toString()))
            }
        }
    }

    private suspend fun commitCritical(access: CriticalAccess, cursor: String) {
        store(access.author).use { db ->
            trace?.invoke("critical-store")
            db.withTransaction {
                trace?.invoke("critical-transaction")
                db.profiles().saveAccess(access)
                trace?.invoke("critical-profile-written")
                db.drafts().cursor(LocalCursor("critical", cursor))
            }
        }
    }

    // A single existing delivery window gets a head start. Never drain a growing outbox here.
    suspend fun prepareUpload(permit: OfflinePermit, eligible: () -> Boolean): String? {
        if (!eligible()) return null
        val (access, cursor) = critical(permit)
        if (!permit.matches(access) || !eligible()) return null
        val source = uploadSource(profileView(access.profile).role) ?: return null
        if (permit.canInbound && eligible()) {
            val store = store(permit.author)
            if (store.use { it.drafts().pendingCount() } > 0) {
                compatibility()
                ack("critical", cursor)
                try {
                    pushDraftOriginals(store, api, settings, sessionToken, maySend = eligible)
                } catch (error: ApiRejected) {
                    // A temporary event endpoint failure leaves the row queued. Transport loss needs a new preflight.
                    if (error.status < 500 && error.status != 429) throw error
                }
                if (eligible()) refreshInventory(store, permit)
            }
        }
        return source.takeIf { eligible() }
    }

    private suspend fun permit(known: OfflinePermit?, access: CriticalAccess, reconnected: Boolean): OfflinePermit? {
        val anchor = permitClock(context)
        if (anchor.boot.isEmpty()) return null
        if (!reconnected && known != null && known.matches(access) && (known.time(anchor) ?: permitDay) < permitDay - 600_000) return known
        val claims = api.request(settings.origin, "/auth/offline-permit", "POST", JSONObject().put("bootMarker", anchor.boot),
            sessionToken, UUID.randomUUID().toString())
        val received = permitClock(context)
        val uncertainty = (received.elapsed - anchor.elapsed + 2).takeIf { received.boot == anchor.boot && it in 1..30_000 }
        val permit = OfflinePermit.bind(settings, claims, anchor, anchorUncertaintyMillis = uncertainty)
        require(permit.matches(access) && permit.time(permitClock(context)) != null)
        check(permit.id != known?.id)
        withContext(Dispatchers.IO) { vault.savePermit(sessionToken, permit.stored()) }
        return permit
    }

    private suspend fun ack(stream: String, cursor: String) {
        api.request(settings.origin, "/sync/ack", "POST", JSONObject().put("stream", stream).put("cursor", cursor), sessionToken)
    }

    suspend fun push(store: ProfileStore, deliveryOnly: Boolean = false, changed: suspend () -> Unit) =
        pushDraftOriginals(store, api, settings, sessionToken.takeUnless { deliveryOnly }, changed = changed)

    private suspend fun regular(store: ProfileStore, criticalCursor: String, permit: OfflinePermit, localChanged: suspend () -> Unit) {
        repeat(5) {
            val last = store.use { it.drafts().cursor("regular") }
            val pkg = try {
                pull("regular", last)
            } catch (error: ApiRejected) {
                if (error.code != "snapshot_required") throw error
                val cursor = restoreSnapshot(store, criticalCursor, permit)
                localChanged()
                ack("regular", cursor)
                return
            }
            val rows = pkg.drafts(store.employeeId)
            require(!pkg.more || (rows.isNotEmpty() && pkg.cursor != last))
            store.commitRegular(pkg.cursor, rows)
            ack("regular", pkg.cursor)
            if (!pkg.more) return
        }
    }

    private suspend fun restoreSnapshot(store: ProfileStore, criticalCursor: String, permit: OfflinePermit) = withInventorySync {
        val snapshot = api.request(settings.origin, "/sync/snapshot", token = sessionToken)
        val critical = SyncPackage(snapshot.getJSONObject("critical"), "critical")
        val regular = SyncPackage(snapshot.getJSONObject("regular"), "regular")
        val access = critical.confirmedAccess()
        require(access.author == permit.author && !regular.more && critical.asOf == regular.asOf)
        if (critical.cursor != criticalCursor || !permit.matches(access)) {
            throw ApiRejected(409, "snapshot_required", "Права изменились. Повторите синхронизацию.")
        }
        val rows = regular.drafts(store.employeeId)
        require(rows.map { it.id }.distinct().size == rows.size)
        store.use { db -> db.withTransaction {
            db.profiles().saveAccess(access)
            db.drafts().cursor(LocalCursor("critical", critical.cursor))
            db.drafts().clearConfirmed()
            for (draft in rows) db.drafts().saveConfirmed(draft)
            db.drafts().cursor(LocalCursor("regular", regular.cursor))
        } }
        regular.cursor
    }

    suspend fun restoreDraft(store: ProfileStore, id: String) {
        val result = api.request(settings.origin, "/production-orders/drafts/$id", token = sessionToken)
        val draft = confirmedDraft(result, store.employeeId)
        require(draft.id == id)
        store.commitRegular(null, listOf(draft))
    }

    private suspend fun refreshCatalog(store: ProfileStore, permit: OfflinePermit) =
        refreshView(store, permit, "catalog", "/items") { CatalogSnapshot.from(it) }

    private suspend fun refreshInventory(store: ProfileStore, permit: OfflinePermit) = withInventorySync {
        refreshView(store, permit, "inventory", "/inventory/snapshot") { InventorySnapshot.from(it) }
    }

    private suspend fun refreshCards(store: ProfileStore, permit: OfflinePermit) =
        refreshView(store, permit, "cards", techCardsPath) { TechCardsSnapshot.from(it) }

    private suspend fun refreshView(store: ProfileStore, permit: OfflinePermit, key: String, path: String, validate: (JSONObject) -> Unit) {
        val view = try {
            api.request(settings.origin, path, token = sessionToken)
        } catch (error: ApiRejected) {
            if (error.status != 404 || key == "inventory") throw error
            null // Older servers have no endpoint for this view.
        }
        if (view != null) {
            if (view.whole("scopeRevision") != permit.scopeRevision) {
                throw ApiRejected(409, "snapshot_required", "Права изменились. Повторите синхронизацию.")
            }
            validate(view)
        }
        store.use { db -> db.withTransaction {
            val dao = db.profiles()
            val row = dao.get(store.employeeId) ?: return@withTransaction
            val profile = JSONObject(row.confirmedJson)
            if (profile.optLong("scopeRevision", -1) == permit.scopeRevision &&
                profile.optLong("approvalEpoch", -1) == permit.approvalEpoch) {
                if (view == null) profile.remove(key) else profile.put(key, view)
                dao.save(row.copy(confirmedJson = profile.toString()))
            }
        } }
    }
}

internal suspend fun ProfileStore.commitRegular(cursor: String?, rows: List<ConfirmedDraft>) = use { db ->
    db.withTransaction {
        val dao = db.drafts()
        for (draft in rows) {
            val previous = dao.confirmed(draft.id)
            if (previous == null || previous.revision < draft.revision) dao.saveConfirmed(draft)
        }
        if (cursor != null) dao.cursor(LocalCursor("regular", cursor))
    }
}
