package ru.productionmf.v2

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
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

internal data class RemainingView(
    val sources: List<RemainingBasis>,
    val missing: List<String>?,
    val results: List<Confirmed>,
    val pending: Pending? = null,
    val confirmed: Confirmed? = null,
) {
    data class Pending(val key: String, val pack: String, val amount: String, val time: String)
    data class Confirmed(val pack: String, val amount: String, val event: String)
}

internal fun missingPackages(sources: List<RemainingBasis>, reported: List<*>?): List<String>? {
    val packs = sources.map { it.pack }.toSet()
    if (reported == null || packs.isEmpty() || packs.size != sources.size) return null
    val missing = reported.filterIsInstance<String>()
    if (missing.toSet().size != reported.size || !packs.containsAll(missing)) return null
    return missing
}

internal fun JSONObject.remainingCoverage(bases: List<RemainingBasis>): List<String>? {
    val reported = optJSONArray("missingConfirmationHandlingUnitIds") ?: return null
    return missingPackages(bases, List(reported.length(), reported::opt))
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
    // A lost v1 receipt and later v2 observations belong to the same start journal.
    val base = batch.optString("startVersionId", version)
    val address = "remaining:$operation:$base:$start"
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
            receipt.getString("versionId") in listOf(base, version) && receipt.getString("startAuthorizationId") == start)
        val event = UUID.fromString(receipt.getString("eventId"))
        return RemainingView.Confirmed(receipt.getString("handlingUnitId"),
            receipt.getString("actualRemaining") + " " + receipt.getString("unit"), event.toString())
    }
    val snapshot = RemainingView(bases, batch.remainingCoverage(bases), List(results.length()) {
        confirmed(results.getJSONObject(it).getJSONObject("receipt"))
    })
    val pending = saved.optJSONObject("pending")
    val command = if (pending != null) {
        check(pending.getString("authorId") == author)
        val body = JSONObject(pending.getString("body"))
        check(body.getString("versionId") in listOf(base, version))
        val key = pending.getString("key")
        if (action !is RemainingAction.Retry) {
            return snapshot.copy(pending = RemainingView.Pending(key, body.getString("handlingUnitId"),
                body.getString("actualRemaining") + " " + body.getString("unit"), body.getString("occurredAt")))
        }
        check(key == action.key)
        pending
    } else when (action) {
        RemainingAction.Open -> return snapshot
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
    return snapshot.copy(missing = null, confirmed = result)
}

@Composable
internal fun RemainingControls(operation: String, stage: String, refresh: Int, blocked: Boolean = false, run: suspend (String, RemainingAction) -> RemainingView) {
    val scope = rememberCoroutineScope()
    var view by remember { mutableStateOf<RemainingView?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    fun submit(action: RemainingAction) {
        if (busy) return
        busy = true
        error = null
        view = view?.copy(missing = null)
        scope.launch {
            var reading = action == RemainingAction.Open
            try {
                if (!reading) {
                    view = run(operation, action)
                    reading = true
                }
                val last = view?.confirmed
                val fresh = run(operation, RemainingAction.Open)
                view = fresh.copy(confirmed = last?.takeIf { it in fresh.results && fresh.pending == null })
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                // A failed refresh loses coverage, never the personal command or receipt.
                val unavailable = when (failure) {
                    is ApiRejected -> failure.status == 429 || failure.status >= 500
                    is java.io.IOException, is org.json.JSONException -> true
                    else -> false
                }
                if (reading && unavailable && view != null) return@launch
                view = null
                error = when {
                    failure is ApiRejected && failure.status == 409 -> "Откройте остаток заново и проверьте свежее основание."
                    failure is ApiRejected && failure.status == 404 -> "Нет доступных расходов этого замеса."
                    failure is ApiRejected && !unavailable -> failure.message
                    reading -> "Статус остатков замеса неизвестен. Откройте снова по Wi-Fi."
                    else -> "Нет квитанции. Откройте остаток снова по Wi-Fi."
                }
            } finally {
                busy = false
            }
        }
    }
    LaunchedEffect(refresh) {
        if (view != null) submit(RemainingAction.Open)
    }
    OutlinedButton(enabled = !busy, onClick = { submit(RemainingAction.Open) }) { Text("Остаток · $stage") }
    error?.let { Text(it) }
    val current = view ?: return
    AlertDialog(
        onDismissRequest = { if (!busy) view = null },
        title = { Text("Остаток упаковки · $stage") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Text("Остатки всего замеса")
                when {
                    current.missing == null -> Text("Статус подтверждений неизвестен")
                    current.missing.isEmpty() -> Text("Все использованные упаковки подтверждены. Это не разрешение на закрытие.")
                    else -> current.missing.forEach { Text("Требует подтверждения · $it") }
                }
                Text("Мои подтверждения")
                current.pending?.let { pending ->
                    Text("Квитанция не получена")
                    Text("Упаковка ${pending.pack}")
                    Text("${pending.amount} · ${pending.time}")
                    OutlinedButton(enabled = !busy, onClick = { submit(RemainingAction.Retry(pending.key)) }) {
                        Text("Повторить подтверждение")
                    }
                }
                current.confirmed?.let {
                    Text("Остаток подтверждён сервером")
                    RemainingReceipt(it)
                }
                val history = current.results - listOfNotNull(current.confirmed)
                if (history.isNotEmpty()) {
                    Text("Сохранённые подтверждения этого замеса")
                    history.asReversed().forEach { RemainingReceipt(it) }
                } else if (current.pending == null && current.confirmed == null) {
                    Text("На этом устройстве ваших квитанций нет")
                }
                if (!blocked && current.pending == null && current.confirmed == null) {
                    Text("Новое подтверждение")
                    RemainingForm(current.sources, busy, ::submit)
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
    var selected by remember(sources) { mutableStateOf(sources.singleOrNull()) }
    val basis = selected
    basis?.let { Text("Версия подтверждения · ${it.version}") }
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
