package ru.productionmf.v2

import android.content.Context
import androidx.room.withTransaction
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.time.Instant
import java.util.concurrent.TimeUnit

data class QueueScope(val key: String, val settings: ServerSettings, val author: String)

private val deliveryLock = Mutex()

private suspend fun DraftDao.readyForDelivery(original: DraftOriginal): Boolean {
    if (!original.original.fitsSyncEnvelope()) {
        status(original.eventId, null, "rejected", "envelope_too_large")
        return false
    }
    val dependencies = JSONObject(original.original).getJSONArray("dependencies")
    for (index in 0 until dependencies.length()) {
        when (outbox(dependencies.getString(index))?.processing) {
            "conflict", "rejected" -> {
                status(original.eventId, null, "conflict", "dependency_failed")
                return false
            }
            "applied", null -> Unit // A restored predecessor may only exist on the server.
            else -> return false
        }
    }
    return true
}

// Blocked edits must not consume the delivery window. Ordinals stay stable when a row is rejected.
internal suspend fun DraftDao.deliveryBatch(reserveType: String? = null): List<Pair<DraftOriginal, DraftOutbox>> {
    val ready = mutableListOf<Pair<DraftOriginal, DraftOutbox>>()
    val limit = 25
    val retryAfter = cursor("reserveRetry")?.toLongOrNull() ?: 0L
    val deferred = mutableListOf<Pair<DraftOriginal, DraftOutbox>>()
    val wrap = mutableListOf<Pair<DraftOriginal, DraftOutbox>>()
    for (waiting in listOf(false, true)) {
        var after = 0L
        while (ready.size < limit) {
            val page = pending(limit, after, waiting)
            for (row in page) {
                if (!readyForDelivery(row)) continue
                val type = JSONObject(row.original).optString("type")
                val reserve = type == "material_consumed" || type == "reserve_reconciled"
                if (reserve && type != reserveType) continue
                val entry = row to checkNotNull(outbox(row.eventId))
                if (reserve && entry.second.reasonCode != null) {
                    val retry = if (row.ordinal > retryAfter) deferred else wrap
                    if (retry.size < limit) retry += entry
                } else ready += entry
                if (ready.size == limit) return ready
            }
            if (page.size < limit) break
            after = page.last().ordinal
        }
    }
    // A missing measurement can last indefinitely. Rotate retries after new work, across restarts.
    val retries = (deferred + wrap).take(limit - ready.size)
    retries.lastOrNull()?.let { cursor(LocalCursor("reserveRetry", it.first.ordinal.toString())) }
    return ready + retries
}

internal fun ApiRejected.permanentReason(type: String): String? = when {
    status == 413 -> "envelope_too_large"
    code == "invalid_offline_proof" -> code
    // A previous server may temporarily reject newer draft versions during rollback.
    type == "inventory_inbound" && status == 400 && code == "invalid_request" -> code
    else -> null
}

internal suspend fun pushDraftOriginals(
    store: ProfileStore, api: WifiApi, settings: ServerSettings, sessionToken: String? = null,
    maySend: () -> Boolean = { true },
    reserveType: String? = null,
    changed: suspend () -> Unit = {},
) = deliveryLock.withLock {
    if (!maySend()) return@withLock
    val (pending, reclassified) = store.use { db ->
        db.withTransaction {
            val dao = db.drafts()
            val before = dao.pendingCount()
            val batch = dao.deliveryBatch(reserveType)
            batch to (dao.pendingCount() != before)
        }
    }
    if (reclassified) changed()
    for ((original, outbox) in pending) {
        if (!maySend()) break
        val event = JSONObject(original.original)
        require(event.getString("authorId") == store.employeeId)
        val reserve = event.getString("type") in setOf("material_consumed", "reserve_reconciled")
        if (reserve) check(sessionToken != null && event.getString("type") == reserveType)
        val ticket = outbox.restoreTicket
        val token = if (ticket != null) "restored-delivery.$ticket"
        else {
            require(event.getString("deviceId") == settings.deviceId)
            sessionToken.takeIf { reserve || reserveType == null } ?: "draft-delivery." + event.getJSONObject("offlineProof").getString("signedPermit")
        }
        val proof = ticket?.let {
            withContext(Dispatchers.IO) { DeviceIdentity.signBytes(settings.deviceId, restoredProof(it, original).toByteArray()) }
        }
        for (attempt in 1..2) {
            val response = try {
                val receipt = api.request(settings.origin, "/sync/events", "POST", token = token,
                    rawBody = original.original, restoredProof = proof)
                require(receipt.get("eventId") == original.eventId && receipt.get("deliveryStatus") == "received" &&
                    receipt.whole("revision") > 0)
                Instant.parse(receipt.get("receivedAt") as String)
                val status = receipt.get("processingStatus") as String
                require(status in setOf("received", "waiting_dependency", "applied", "conflict", "rejected"))
                val reason = receipt.optString("reasonCode").takeIf { it.isNotBlank() }
                if (status in setOf("waiting_dependency", "conflict", "rejected")) require(reason != null)
                status to reason
            } catch (error: ApiRejected) {
                if (reserve && ((error.status == 409 && error.code == "version_stale") ||
                        (error.status == 403 && error.code == "permission_denied") ||
                        (error.status == 404 && error.code == "not_found"))) {
                    store.use { it.drafts().status(original.eventId, null, "pending", error.code) }
                    changed()
                    break
                }
                val reason = error.permanentReason(event.getString("type"))
                if (reason != null) {
                    store.use { it.drafts().status(original.eventId, null, "rejected", reason) }
                    changed()
                    break
                }
                if (ticket != null && error.status == 403) {
                    // The owner can refresh the destination proof by explicitly restoring the copy again.
                    store.use { it.drafts().status(original.eventId, null, outbox.processing, error.code) }
                    break
                }
                if (error.code != "idempotency_mismatch") throw error
                store.use { it.drafts().status(original.eventId, null, "conflict", error.code) }
                changed()
                break
            }
            val (status, reason) = response
            store.use { it.drafts().status(original.eventId, "received", status, reason) }
            changed()
            if (status != "received") break
        }
    }
}

internal fun restoredProof(ticket: String, original: DraftOriginal): String =
    listOf("mf-restore-v1", ticket, original.eventId, sourceChecksum(original.original)).joinToString("\u0000")

internal suspend fun deliverClosedQueues(
    context: Context, vault: Vault, send: suspend (QueueScope, ProfileStore) -> Unit,
): Boolean {
    var retry = false
    for (scope in vault.queueScopes()) {
        if (vault.activeQueue(scope.settings, scope.author)) continue
        val store = ProfileStore(context, vault, scope.settings, scope.author)
        try {
            vault.publishQueueCount(scope.settings, scope.author, store.use { it.drafts().awaitingDelivery() })
            if (store.use { it.drafts().backgroundPending() } == 0) continue
            send(scope, store)
            vault.publishQueueCount(scope.settings, scope.author, store.use { it.drafts().awaitingDelivery() })
            if (store.use { it.drafts().backgroundPending() } > 0) retry = true
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            retry = true
        }
    }
    return retry
}

class QueueDeliveryWorker(context: Context, parameters: WorkerParameters) : CoroutineWorker(context, parameters) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val vault = Vault(applicationContext)
        val retry = WifiApi(applicationContext).use { api ->
            val closedRetry = deliverClosedQueues(applicationContext, vault) { scope, store ->
                api.confirm(scope.settings)
                // The worker only reads signed originals and writes receipts.
                pushDraftOriginals(store, api, scope.settings, maySend = { !vault.activeQueue(scope.settings, scope.author) })
            }
            val uploadRetry = try {
                deliverUploads(applicationContext, vault, api)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: ApiRejected) {
                error.status >= 500 || error.status == 429
            } catch (_: java.io.IOException) {
                true
            } catch (_: Exception) {
                false
            }
            closedRetry || uploadRetry
        }
        if (retry) Result.retry() else Result.success()
    }

    companion object {
        private val constraints = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

        internal fun immediateRequest() = OneTimeWorkRequestBuilder<QueueDeliveryWorker>()
            .setConstraints(constraints).setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()

        internal fun periodicRequest() = PeriodicWorkRequestBuilder<QueueDeliveryWorker>(15, TimeUnit.MINUTES)
            .setConstraints(constraints).setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()

        fun schedule(context: Context) {
            val manager = WorkManager.getInstance(context)
            manager.enqueueUniquePeriodicWork("draft-delivery-periodic", ExistingPeriodicWorkPolicy.KEEP, periodicRequest())
            manager.enqueueUniqueWork("draft-delivery", ExistingWorkPolicy.KEEP, immediateRequest())
        }
    }
}
