package ru.productionmf.v2

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.Modifier
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.util.UUID

internal data class SubmissionView(
    val version: String, val start: String, val pending: String?, val event: String?,
    val rejected: List<RejectedCommand>, val snapshot: String, val stale: Boolean,
)

// The Vault address already scopes the original to this device, author and operation.
private fun JSONObject.rejectedSubmissions(version: String, start: String): List<RejectedCommand> {
    val records = optJSONArray("rejected") ?: return emptyList()
    return buildList {
        for (index in records.length() - 1 downTo 0) {
            val record = records.getJSONObject(index)
            val raw = record.getString("body")
            val body = JSONObject(raw)
            if (body.getString("versionId") != version || body.getString("startAuthorizationId") != start) continue
            val title = if (record.optString("code") == "late_mixing_submission") "Конфликт передачи" else "Отклонённая передача"
            add(RejectedCommand(title, record.getString("reason"), record.getString("key"), raw))
        }
    }
}

private class SubmissionBlocked : Exception()
private class SnapshotChanged : Exception()
private class ReceiptMismatch : Exception()

// A second Activity must not sign a new ACK while a handoff is being saved or retried.
internal val submissionLock = Mutex()

internal fun submissionAddress(operation: String, version: String, start: String) = "submission:$operation:$version:$start"

internal suspend fun mixingSubmission(
    wifi: WifiApi, vault: Vault, settings: ServerSettings, session: String, author: String,
    operation: String, confirmed: SubmissionView?,
): SubmissionView = submissionLock.withLock {
    submitOrRead(wifi, vault, settings, session, author, operation, confirmed)
}

private suspend fun submitOrRead(
    wifi: WifiApi, vault: Vault, settings: ServerSettings, session: String, author: String,
    operation: String, confirmed: SubmissionView?,
): SubmissionView {
    fun checkSession() {
        check(vault.session() == session && vault.settings() == settings)
        check(OfflinePermit.restore(settings, checkNotNull(vault.activePermit(session))).author == author)
    }
    wifi.confirm(settings)
    checkSession()
    val path = "/operations/$operation"
    val batch = wifi.request(settings.origin, "$path/measurements", token = session)
    checkSession()
    check(batch.getString("operationId") == operation && batch.getString("operationStatus") == "Операция не закрыта")
    val base = batch.getString("versionId")
    val effective = batch.optString("requirementsVersionId", base)
    val start = batch.getString("startAuthorizationId")
    val previous = if (base == effective) null else vault.criticalStart(settings, author, submissionAddress(operation, base, start))
    val version = if (previous?.has("pending") == true) base else effective
    val address = submissionAddress(operation, version, start)
    val saved = vault.criticalStart(settings, author, address) ?: JSONObject()
    val command = saved.optJSONObject("pending")
    val view = SubmissionView(version, start, command?.getString("key"),
        if (command == null) batch.opt("submittedEventId") as? String else null,
        saved.rejectedSubmissions(version, start) + (if (version == base) emptyList() else previous?.rejectedSubmissions(base, start).orEmpty()),
        batch.getString("snapshot"), batch.getBoolean("resubmissionRequired"))
    if (confirmed == null || view.event != null) return view
    if (command == null && batch.optBoolean("submissionBlocked")) throw SubmissionBlocked()
    if (command == null && confirmed.snapshot != view.snapshot) throw SnapshotChanged()
    check(confirmed.copy(snapshot = view.snapshot, stale = view.stale) == view)
    fun store() {
        checkSession()
        vault.saveCriticalStart(settings, session, author, address, saved)
    }
    if (command == null) {
        val key = UUID.randomUUID().toString()
        val body = JSONObject().put("versionId", version).put("startAuthorizationId", start).put("snapshot", view.snapshot)
        val event = JSONObject(body.toString()).put("type", "mixing_submission").put("eventId", key)
            .put("operationId", operation).put("authorId", author).put("deviceId", settings.deviceId)
            .put("occurredAt", Instant.now().toString())
        val signature = DeviceIdentity.signBytes(settings.deviceId, canonicalOrderPlan(event).toByteArray())
        body.put("signedOriginal", canonicalOrderPlan(event.put("deviceSignature", signature)))
        saved.put("pending", JSONObject().put("key", key).put("body", body.toString()))
        store()
    }
    // Even the first POST must come from the committed queue entry.
    val original = command ?: checkNotNull(vault.criticalStart(settings, author, address)).getJSONObject("pending")
    currentCoroutineContext().ensureActive()
    return withContext(NonCancellable) {
        checkSession()
        val receipt = try {
            wifi.request(settings.origin, "$path/mixing-submissions", "POST", token = session,
                idempotencyKey = original.getString("key"), rawBody = original.getString("body"))
        } catch (failure: ApiRejected) {
            if (failure.status == 400 || failure.status == 409) {
                if (failure.code.isBlank()) throw ReceiptMismatch()
                if (failure.code == "late_mixing_submission") {
                    val receipt = checkNotNull(failure.conflict)
                    val signed = JSONObject(original.getString("body")).getString("signedOriginal")
                    val event = JSONObject(signed)
                    if (failure.status != 409 || receipt.optString("status") != "conflict" ||
                        receipt.optString("eventId") != original.getString("key") ||
                        receipt.optString("originalHash") != sourceChecksum(signed) ||
                        !validUuid(receipt.optString("conflictId")) ||
                        listOf("operationId", "authorId", "deviceId", "versionId", "startAuthorizationId", "occurredAt")
                            .any { receipt.opt(it) != event.get(it) }) throw ReceiptMismatch()
                    Instant.parse(receipt.getString("receivedAt"))
                    original.put("receipt", receipt)
                }
                val rejected = saved.optJSONArray("rejected") ?: JSONArray()
                saved.put("rejected", rejected.put(original.put("code", failure.code).put("reason", failure.message)))
                saved.remove("pending")
                store()
            }
            throw failure
        }
        check(receipt.getString("operationId") == operation && receipt.getString("authorId") == author &&
            receipt.getString("versionId") == version && receipt.getString("startAuthorizationId") == start)
        val event = receipt.getString("eventId")
        // Older unsigned commands received a server-generated event ID.
        if (event != original.getString("key") && JSONObject(original.getString("body")).has("signedOriginal")) {
            throw ReceiptMismatch()
        }
        UUID.fromString(event)
        Instant.parse(receipt.getString("receivedAt"))
        saved.remove("pending")
        saved.optJSONObject("receipt")?.let { previous ->
            val history = saved.optJSONArray("history") ?: JSONArray()
            saved.put("history", history.put(JSONObject().put("receipt", previous).put("original", saved.getJSONObject("original"))))
        }
        saved.put("original", original).put("receipt", receipt)
        store()
        if (command != null) submitOrRead(wifi, vault, settings, session, author, operation, null)
        else view.copy(pending = null, event = event, stale = false)
    }
}

@Composable
internal fun SubmissionControls(operation: String, stage: String, blocked: Boolean, run: suspend (String, SubmissionView?) -> SubmissionView) {
    val scope = rememberCoroutineScope()
    var view by remember { mutableStateOf<SubmissionView?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    fun request(confirmed: SubmissionView?) {
        if (busy) return
        busy = true
        error = null
        scope.launch {
            try {
                view = run(operation, confirmed)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: SubmissionBlocked) {
                view = null
                error = "Ошибка версии. Новая передача запрещена."
            } catch (_: SnapshotChanged) {
                view = null
                error = "Данные изменились. Проверьте весь замес и откройте передачу снова."
            } catch (_: ReceiptMismatch) {
                view = null
                error = "Квитанция относится к другой передаче. Откройте передачу снова по Wi-Fi."
            } catch (failure: Exception) {
                view = null
                error = if (failure is ApiRejected) failure.message
                    else "Нет квитанции. Откройте передачу снова по Wi-Fi."
            } finally {
                busy = false
            }
        }
    }
    OutlinedButton(enabled = !busy, onClick = { request(null) }) { Text("На проверку · $stage") }
    error?.let { Text(it) }
    val current = view ?: return
    AlertDialog(
        onDismissRequest = { if (!busy) view = null },
        title = { Text("Передача замеса · $stage") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Text("Версия передачи · ${current.version}")
                if (blocked) Text("Ошибка версии. Новая передача запрещена.")
                Text(when {
                    current.event != null -> "Замес передан на проверку. Квитанция ${current.event}"
                    current.pending != null -> "Ответ не получен. Повторить исходный запрос с тем же ключом?"
                    current.stale -> "Проверка устарела. Проверьте данные и повторно передайте весь замес."
                    else -> "Проверьте, что все факты введены. Передача не закрывает операцию."
                })
                RejectedCommands(current.rejected)
            }
        },
        confirmButton = {
            if (current.event == null && (!blocked || current.pending != null)) OutlinedButton(enabled = !busy, onClick = { request(current) }) {
                Text(if (current.pending == null) "Передать весь замес на проверку" else "Повторить исходный запрос")
            }
        },
        dismissButton = { OutlinedButton(enabled = !busy, onClick = { view = null }) { Text("Закрыть") } },
    )
}
