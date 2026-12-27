package ru.productionmf.v2

import android.content.Context
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import java.io.IOException

internal fun uploadSource(role: String?) = when (role) {
    "qa" -> "qa"
    "warehouse" -> "supplier"
    else -> null
}

// Closed queues use delivery proofs. Files require the active employee's live session.
internal suspend fun deliverUploads(context: Context, vault: Vault, api: WifiApi): Boolean {
    if (!vault.hasUploadHints()) return false
    val settings = vault.settings() ?: return false
    val token = vault.session() ?: return false
    val sync = DraftSync(context, api, vault, settings, token)
    val permit = sync.savedPermit() ?: return false
    if (permit.time(permitClock(context)) == null) return false
    fun eligible() = vault.settings() == settings && vault.session() == token &&
        sync.savedPermit()?.let { it.id == permit.id && it.time(permitClock(context)) != null } == true

    val pending = listOf("qa", "supplier").associateWith {
        vault.uploadCases(uploadOwner(settings, permit.author, it))
    }
    if (pending.values.all { it.isEmpty() }) return false
    if (!eligible()) return true
    sync.confirm()
    val request = QualityRequest { path, body, key, method ->
        currentCoroutineContext().ensureActive()
        if (!eligible()) throw IOException("Сессия или допуск изменились")
        api.request(settings.origin, path, method, body, token, key, uploadRevision = permit.scopeRevision.takeIf { method != "GET" })
    }
    val access = SyncPackage(request("/sync/critical"), "critical").access() ?: return false
    if (!permit.matches(access)) return false
    val source = uploadSource(profileView(access.profile).role) ?: return false
    var retry = false
    for ((id, caseId) in pending.getValue(source)) {
        if (!eligible()) return true
        if (!validUuid(caseId)) continue
        try {
            OriginalUploads(context, settings, permit.author, source, caseId).resume(id, request, automatic = true)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: ApiRejected) {
            if (error.status == 401) break
            if (error.status >= 500 || error.status == 429) retry = true
        } catch (_: java.io.FileNotFoundException) {
            // A crash before atomic rename can leave a lookup without a staged file.
        } catch (_: IOException) {
            retry = true
        } catch (_: Exception) {
            // A damaged encrypted file must not block other originals.
        }
    }
    return retry
}
