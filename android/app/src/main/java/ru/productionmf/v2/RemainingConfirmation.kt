package ru.productionmf.v2

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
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

internal data class RemainingBasis(
    val operation: String, val version: String, val start: String, val pack: String,
    val event: String, val observed: String, val unit: String,
) {
    fun differs(value: String) = value.toBigDecimal().compareTo(observed.toBigDecimal()) != 0

    fun body(current: List<RemainingBasis>, actual: String, remeasured: Boolean): String {
        if (current.singleOrNull { it.pack == pack } != this) {
            throw ApiRejected(409, "version_stale", "Основание изменилось")
        }
        require(actual.validObservation() && (remeasured || !differs(actual)))
        return JSONObject().put("versionId", version).put("handlingUnitId", pack)
            .put("consumptionEventId", event).put("unit", unit).put("actualRemaining", actual)
            .put("remeasured", remeasured).put("occurredAt", Instant.now().toString()).toString()
    }
}

internal sealed interface RemainingAction {
    data object Open : RemainingAction
    data class Confirm(val basis: RemainingBasis, val actual: String, val remeasured: Boolean) : RemainingAction
    data class Retry(val key: String) : RemainingAction
}

internal sealed interface RemainingView {
    data class Choose(val sources: List<RemainingBasis>, val results: List<Confirmed>) : RemainingView
    data class Pending(val key: String, val pack: String, val amount: String, val time: String) : RemainingView
    data class Confirmed(val pack: String, val amount: String, val event: String) : RemainingView
}

internal suspend fun confirmRemaining(
    wifi: WifiApi, vault: Vault, settings: ServerSettings, session: String, author: String,
    operation: String, action: RemainingAction,
): RemainingView {
    fun checkSession() {
        check(vault.session() == session && vault.settings() == settings)
        check(OfflinePermit.restore(settings, checkNotNull(vault.activePermit(session))).author == author)
    }
    val path = "/operations/$operation/mixing-inputs"
    wifi.confirm(settings)
    checkSession()
    val batch = wifi.request(settings.origin, "$path/remaining-bases", token = session)
    checkSession()
    check(batch.getString("operationId") == operation)
    val version = batch.getString("versionId")
    val start = batch.getString("startAuthorizationId")
    val address = "remaining:$operation:$version:$start"
    val saved = vault.criticalStart(settings, author, address) ?: JSONObject()
    fun store() {
        checkSession()
        vault.saveCriticalStart(settings, session, author, address, saved)
    }
    val sources = batch.getJSONArray("sources")
    val bases = List(sources.length()) { index ->
        val row = sources.getJSONObject(index)
        RemainingBasis(operation, version, start, row.getString("handlingUnitId"), row.getString("eventId"),
            row.getString("remainingObserved"), row.getString("unit"))
    }
    check(bases.isNotEmpty() && bases.all { it.unit.isNotBlank() && it.observed.validObservation() })
    val results = saved.optJSONArray("results") ?: JSONArray()
    fun confirmed(receipt: JSONObject): RemainingView.Confirmed {
        check(receipt.getString("operationId") == operation && receipt.getString("authorId") == author &&
            receipt.getString("versionId") == version && receipt.getString("startAuthorizationId") == start)
        val event = UUID.fromString(receipt.getString("eventId"))
        return RemainingView.Confirmed(receipt.getString("handlingUnitId"),
            receipt.getString("actualRemaining") + " " + receipt.getString("unit"), event.toString())
    }
    val pending = saved.optJSONObject("pending")
    val command = if (pending != null) {
        check(pending.getString("authorId") == author)
        val body = JSONObject(pending.getString("body"))
        check(body.getString("versionId") == version)
        val key = pending.getString("key")
        if (action !is RemainingAction.Retry) {
            return RemainingView.Pending(key, body.getString("handlingUnitId"),
                body.getString("actualRemaining") + " " + body.getString("unit"), body.getString("occurredAt"))
        }
        check(key == action.key)
        pending
    } else when (action) {
        RemainingAction.Open -> return RemainingView.Choose(bases, List(results.length()) {
            confirmed(results.getJSONObject(it).getJSONObject("receipt"))
        })
        is RemainingAction.Retry -> error("Нет сохранённого подтверждения")
        is RemainingAction.Confirm -> {
            val record = JSONObject().put("authorId", author).put("key", UUID.randomUUID().toString())
                .put("body", action.basis.body(bases, action.actual, action.remeasured)).put("observed", action.basis.observed)
            saved.put("pending", record)
            store()
            record
        }
    }

    // Only the original POST can recover its receipt. A newer draw must never replace its event ID.
    val raw = command.getString("body")
    currentCoroutineContext().ensureActive()
    val receipt = try {
        // Once submitted, finish reading this one bounded reply even if the screen leaves.
        // WifiApi still cancels the call on route loss. store() rechecks the author and session.
        withContext(NonCancellable) {
            checkSession()
            wifi.request(settings.origin, "$path/confirm-remaining", "POST", token = session,
                idempotencyKey = command.getString("key"), rawBody = raw)
        }
    } catch (failure: ApiRejected) {
        if (failure.status == 400 || failure.status == 409) {
            val rejected = saved.optJSONArray("rejected") ?: JSONArray()
            saved.put("rejected", rejected.put(command.put("code", failure.code).put("reason", failure.message)))
            saved.remove("pending")
            store()
        }
        throw failure
    }
    val input = JSONObject(raw)
    check(receipt.getString("receivedAt").isNotBlank() &&
        receipt.getString("remainingObserved") == command.getString("observed") &&
        input.keys().asSequence().all { receipt.get(it) == input.get(it) })
    val result = confirmed(receipt)
    // Commit the original and receipt together before the UI can discard a late result.
    saved.put("results", results.put(command.put("receipt", receipt)))
    saved.remove("pending")
    store()
    return result
}

@Composable
internal fun RemainingControls(operation: String, stage: String, run: suspend (String, RemainingAction) -> RemainingView) {
    val scope = rememberCoroutineScope()
    var view by remember { mutableStateOf<RemainingView?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    fun submit(action: RemainingAction) {
        if (busy) return
        busy = true
        error = null
        scope.launch {
            try {
                view = run(operation, action)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                view = null
                error = when {
                    failure is ApiRejected && failure.status == 409 -> "Откройте остаток заново и проверьте свежее основание."
                    failure is ApiRejected && failure.status == 404 -> "Нет доступных расходов этого замеса."
                    failure is ApiRejected -> failure.message
                    else -> "Нет квитанции. Откройте остаток снова по Wi-Fi."
                }
            } finally {
                busy = false
            }
        }
    }
    OutlinedButton(enabled = !busy, onClick = { submit(RemainingAction.Open) }) { Text("Остаток · $stage") }
    error?.let { Text(it) }
    val current = view ?: return
    AlertDialog(
        onDismissRequest = { if (!busy) view = null },
        title = { Text("Остаток упаковки · $stage") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                when (current) {
                    is RemainingView.Choose -> {
                        if (current.results.isNotEmpty()) {
                            Text("Сохранённые подтверждения этого замеса")
                            current.results.asReversed().forEach { RemainingReceipt(it) }
                            Text("Новое подтверждение")
                        }
                        RemainingForm(current.sources, busy, ::submit)
                    }
                    is RemainingView.Pending -> {
                        Text("Квитанция не получена")
                        Text("Упаковка ${current.pack}")
                        Text("${current.amount} · ${current.time}")
                        OutlinedButton(enabled = !busy, onClick = { submit(RemainingAction.Retry(current.key)) }) {
                            Text("Повторить подтверждение")
                        }
                    }
                    is RemainingView.Confirmed -> {
                        Text("Остаток подтверждён сервером")
                        RemainingReceipt(current)
                    }
                }
            }
        },
        confirmButton = { OutlinedButton(enabled = !busy, onClick = { view = null }) { Text("Закрыть") } },
    )
}

@Composable
private fun RemainingReceipt(result: RemainingView.Confirmed) {
    Text("Упаковка ${result.pack}")
    Text(result.amount)
    Text("Квитанция ${result.event}")
}

@Composable
private fun RemainingForm(sources: List<RemainingBasis>, busy: Boolean, submit: (RemainingAction) -> Unit) {
    var selected by remember { mutableStateOf(sources.singleOrNull()) }
    val basis = selected
    if (basis == null) {
        Text("Выберите упаковку по её идентификатору")
        for (row in sources) {
            OutlinedButton(onClick = { selected = row }) { Text("${row.pack}\n${row.observed} ${row.unit}") }
        }
        return
    }
    Text("Упаковка ${basis.pack}")
    Text("После расхода в этом замесе: ${basis.observed} ${basis.unit}")
    var actual by remember(basis) { mutableStateOf("") }
    var measured by remember(basis, actual) { mutableStateOf("") }
    OutlinedTextField(actual, { actual = it.replace(',', '.') }, enabled = !busy, singleLine = true,
        label = { Text("Фактический остаток, ${basis.unit}") })
    val mismatch = actual.validObservation() && basis.differs(actual)
    if (mismatch) {
        Text("Значения расходятся. Перемерьте остаток и введите результат.")
        OutlinedTextField(measured, { measured = it.replace(',', '.') }, enabled = !busy, singleLine = true,
            label = { Text("После перемера, ${basis.unit}") })
    }
    val value = if (mismatch) measured else actual
    if (value.isNotEmpty() && !value.validObservation()) Text("Введите неотрицательное число, включая ноль.")
    OutlinedButton(enabled = !busy && value.validObservation(), onClick = {
        submit(RemainingAction.Confirm(basis, value, mismatch))
    }) { Text(if (mismatch) "Подтвердить перемер" else "Подтвердить остаток") }
}
