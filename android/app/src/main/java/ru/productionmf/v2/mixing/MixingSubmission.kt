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
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.util.UUID

internal data class SubmissionView(
    val version: String, val start: String, val pending: String?, val event: String?,
    val rejected: List<RejectedCommand>,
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
            add(RejectedCommand("Отклонённая передача", record.getString("reason"), record.getString("key"), raw))
        }
    }
}

internal suspend fun mixingSubmission(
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
    val version = batch.getString("versionId")
    val start = batch.getString("startAuthorizationId")
    val address = "submission:$operation:$version:$start"
    val saved = vault.criticalStart(settings, author, address) ?: JSONObject()
    val command = saved.optJSONObject("pending")
    val view = SubmissionView(version, start, command?.getString("key"), saved.optJSONObject("receipt")?.getString("eventId"),
        saved.rejectedSubmissions(version, start))
    if (confirmed == null || view.event != null) return view
    check(confirmed == view)
    fun store() {
        checkSession()
        vault.saveCriticalStart(settings, session, author, address, saved)
    }
    val original = command ?: JSONObject().put("key", UUID.randomUUID().toString())
        .put("body", JSONObject().put("versionId", version).put("startAuthorizationId", start).toString())
    if (command == null) {
        saved.put("pending", original)
        store()
    }
    currentCoroutineContext().ensureActive()
    return withContext(NonCancellable) {
        checkSession()
        val receipt = try {
            wifi.request(settings.origin, "$path/mixing-submissions", "POST", token = session,
                idempotencyKey = original.getString("key"), rawBody = original.getString("body"))
        } catch (failure: ApiRejected) {
            if (failure.status == 400 || failure.status == 409) {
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
        UUID.fromString(event)
        Instant.parse(receipt.getString("receivedAt"))
        saved.remove("pending")
        saved.put("original", original).put("receipt", receipt)
        store()
        view.copy(pending = null, event = event)
    }
}

@Composable
internal fun SubmissionControls(operation: String, stage: String, run: suspend (String, SubmissionView?) -> SubmissionView) {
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
                Text(when {
                    current.event != null -> "Замес передан на проверку. Квитанция ${current.event}"
                    current.pending != null -> "Ответ не получен. Повторить исходный запрос с тем же ключом?"
                    else -> "Проверьте, что все факты введены. Передача не закрывает операцию."
                })
                RejectedCommands(current.rejected)
            }
        },
        confirmButton = {
            if (current.event == null) OutlinedButton(enabled = !busy, onClick = { request(current) }) {
                Text(if (current.pending == null) "Передать весь замес на проверку" else "Повторить исходный запрос")
            }
        },
        dismissButton = { OutlinedButton(enabled = !busy, onClick = { view = null }) { Text("Закрыть") } },
    )
}
