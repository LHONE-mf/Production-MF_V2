package ru.productionmf.v2

import android.content.Context
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Owns the current token and permit, with Vault as their durable representation. */
internal class FoundationSession(
    private val context: Context,
    private val wifi: WifiApi,
    private val vault: Vault,
) {
    private data class Active(val token: String, val permit: OfflinePermit? = null, val identity: Any = Any())
    @Volatile private var active: Active? = null
    val token get() = active?.token
    val identity get() = active?.identity
    val permit get() = active?.permit

    suspend fun restore(): ServerSettings? = withContext(Dispatchers.IO) {
        vault.pendingIds().forEach { LogoutWorker.enqueue(context, it) }
        val settings = vault.settings()
        active = vault.session()?.let { secret ->
            val saved = settings?.let { configured ->
                runCatching { DraftSync(context, wifi, vault, configured, secret).savedPermit() }.getOrNull()?.also {
                    if (it.canQueue) vault.registerQueue(configured, it.author)
                }
            }
            Active(secret, saved)
        }
        settings
    }

    suspend fun accept(token: String) {
        withContext(Dispatchers.IO) { vault.saveSession(token) }
        active = Active(token)
    }

    fun publishPermit(token: String, permit: OfflinePermit?) {
        val current = checkNotNull(active)
        check(current.token == token)
        active = current.copy(permit = permit)
    }

    suspend fun clearPermit(token: String) {
        publishPermit(token, null)
        withContext(Dispatchers.IO) { vault.clearPermit() }
    }

    fun owns(token: String, permit: OfflinePermit): Boolean {
        val current = active ?: return false
        return current.token == token && current.permit == permit
    }

    suspend fun hideExpiredPermit(hide: () -> Unit) {
        val current = active ?: return
        val permit = current.permit ?: return
        if (permit.time(permitClock(context)) != null) return
        hide()
        if (permit.invalidate()) {
            withContext(Dispatchers.IO) { runCatching { vault.invalidatePermit(current.token, permit.id) } }
        }
    }

    suspend fun revoke() {
        active = null
        withContext(Dispatchers.IO) { vault.clearSession() }
    }

    suspend fun logout(settings: ServerSettings, closed: () -> Unit) {
        val current = checkNotNull(active)
        val id = withContext(Dispatchers.IO) {
            val permit = current.permit
            if (permit != null && (permit.canQueue || permit.reserveType != null)) {
                val store = ProfileStore(context, vault, settings, permit.author)
                try {
                    vault.publishQueueCount(settings, permit.author, store.use { it.drafts().awaitingDelivery() })
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    // A count failure must not prevent local logout.
                }
            }
            vault.queueLogout(settings, current.token)
        }
        active = null
        closed()
        QueueDeliveryWorker.schedule(context)
        try {
            wifi.revoke(settings, current.token)
            withContext(Dispatchers.IO) { vault.finishLogout(id) }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            LogoutWorker.enqueue(context, id)
        }
    }
}
