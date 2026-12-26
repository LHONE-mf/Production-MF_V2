package ru.productionmf.v2

import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.util.UUID

internal data class PreparationStep(val type: String = "", val mode: String = "")
internal data class PreparationInput(val before: String, val after: String, val steps: List<PreparationStep>) {
    fun valid() = before.replace(',', '.').validObservation() && after.replace(',', '.').validObservation() &&
        steps.isNotEmpty() && steps.all { it.type.validReason() && (it.mode.isEmpty() || it.mode.validReason()) }
}

internal data class PreparationItem(val id: String, val unit: String, val packages: List<String>) {
    fun conflict(recorded: Set<String>, available: List<PreparationItem>): String? = when {
        id.lowercase() in recorded -> "Наблюдение по компоненту уже записано. Исходная команда не отправлена."
        this !in available -> "Изменился резерв компонента. Исходная команда не отправлена."
        else -> null
    }
}

internal data class PreparationView(
    val scope: String, val version: String, val start: String, val items: List<PreparationItem>,
    val gaps: List<ModeGap>, val awaitingCheck: Boolean,
    val pending: String?, val original: String?, val receipts: List<String>, val rejected: List<RejectedCommand>,
)

internal sealed interface PreparationAction {
    data object Open : PreparationAction
    data class Record(val view: PreparationView, val item: PreparationItem, val input: PreparationInput,
                      val time: Instant = Instant.now()) : PreparationAction
    data class AddMode(val view: PreparationView, val gap: ModeGap, val mode: String,
                       val time: Instant = Instant.now()) : PreparationAction
    data class Retry(val start: String, val version: String, val key: String) : PreparationAction
}

private fun PreparationAction.Record.original(): JSONObject {
    require(input.valid() && item in view.items)
    val steps = JSONArray()
    for (step in input.steps) {
        steps.put(JSONObject().put("type", step.type).apply { if (step.mode.isNotEmpty()) put("mode", step.mode) })
    }
    val body = JSONObject().put("versionId", view.version).put("startAuthorizationId", view.start)
        .put("itemId", item.id).put("occurredAt", time.toString()).put("unit", item.unit)
        .put("massBefore", input.before.replace(',', '.')).put("massAfter", input.after.replace(',', '.'))
        .put("steps", steps)
    return JSONObject().put("key", UUID.randomUUID().toString()).put("body", body.toString())
}

private fun PreparationAction.AddMode.original(): JSONObject {
    require(gap in view.gaps && mode.validReason())
    val body = JSONObject().put("versionId", view.version).put("startAuthorizationId", view.start)
        .put("itemId", gap.item).put("occurredAt", time.toString()).put("observationEventId", gap.event)
        .put("stepNumber", gap.number).put("mode", mode)
    return JSONObject().put("key", UUID.randomUUID().toString()).put("body", body.toString())
}

private fun candidates(data: JSONObject, operation: String, version: String, recorded: Set<String>): List<PreparationItem> {
    check(data.getString("operationId") == operation && data.getString("versionId") == version)
    val sources = data.getJSONArray("sources").objects()
    check(sources.isNotEmpty())
    return sources.groupBy { it.get("itemId") as String }.mapNotNull { (id, rows) ->
        UUID.fromString(id)
        val unit = rows.map { it.get("unit") as String }.distinct().single()
        if (unit !in massUnits || id.lowercase() in recorded) return@mapNotNull null
        PreparationItem(id, unit, rows.map { it.get("packageCode") as String }.sorted())
    }
}

internal suspend fun mixingPreparation(
    wifi: WifiApi, vault: Vault, settings: ServerSettings, session: String, author: String,
    operation: String, action: PreparationAction,
): PreparationView {
    fun checkSession() {
        check(vault.session() == session && vault.settings() == settings)
        check(OfflinePermit.restore(settings, checkNotNull(vault.activePermit(session))).author == author)
    }
    val scope = "${settings.scope}:${settings.deviceId}:$author:$operation"
    fun addressFor(version: String, start: String) = "preparation:$operation:$version:$start"
    checkSession()
    // The operator lock serializes this read/write. Persist the original before any network call.
    fun persist(view: PreparationView, command: JSONObject) {
        check(view.scope == scope)
        val target = addressFor(view.version, view.start)
        val local = vault.criticalStart(settings, author, target) ?: JSONObject()
        check(!local.has("pending"))
        local.put("pending", command)
        vault.saveCriticalStart(settings, session, author, target, local)
    }
    when (action) {
        is PreparationAction.Record -> persist(action.view, action.original().put("checkPackages", JSONArray(action.item.packages)))
        is PreparationAction.AddMode -> persist(action.view, action.original())
        else -> Unit
    }
    wifi.confirm(settings)
    checkSession()
    val path = "/operations/$operation/mixing-preparations"
    val batch = wifi.request(settings.origin, path, token = session)
    checkSession()
    check(batch.getString("operationId") == operation)
    val version = batch.getString("versionId")
    val start = batch.getString("startAuthorizationId")
    val address = addressFor(version, start)
    val saved = vault.criticalStart(settings, author, address) ?: JSONObject()
    val pending = saved.optJSONObject("pending")
    when (action) {
        PreparationAction.Open -> Unit
        is PreparationAction.AddMode -> check(action.view.start == start && action.view.version == version)
        is PreparationAction.Record -> check(action.view.start == start && action.view.version == version)
        is PreparationAction.Retry -> check(action.start == start && action.version == version &&
            pending?.getString("key") == action.key)
    }
    val observations = batch.getJSONArray("observations").objects()
    val recorded = observations.map { it.getJSONObject("observation").getString("itemId").lowercase() }.toSet()
    // Older pending commands may already have reached the server. Only a first send needs the reserve.
    val awaitingCheck = pending?.has("checkPackages") == true
    val items = if (pending != null && (!awaitingCheck || action == PreparationAction.Open)) emptyList() else try {
        candidates(wifi.request(settings.origin, "/operations/$operation/mixing-inputs", token = session),
            operation, version, recorded)
    } catch (failure: ApiRejected) {
        if (awaitingCheck || failure.status != 404) throw failure
        emptyList()
    }
    checkSession()
    val confirmed = saved.optJSONArray("confirmed") ?: JSONArray()
    val rejected = saved.optJSONArray("rejected") ?: JSONArray()
    fun view(choices: List<PreparationItem>): PreparationView {
        val active = saved.optJSONObject("pending")
        val gaps = if (action == PreparationAction.Open && active == null)
            observations.flatMap { it.modeGaps(author, version, start) } else emptyList()
        return PreparationView(scope, version, start, choices, gaps, active?.has("checkPackages") == true,
            active?.getString("key"), active?.getString("body"),
            confirmed.objects().map { it.getJSONObject("receipt").getString("eventId") },
            rejected.objects().map {
                val title = if (it.optString("code") == "local_conflict") "Конфликт подготовки" else "Отклонённая подготовка"
                RejectedCommand(title, it.getString("reason"), it.getString("key"), it.getString("body"))
            })
    }
    fun store() {
        checkSession()
        vault.saveCriticalStart(settings, session, author, address, saved)
    }
    if (action == PreparationAction.Open) return view(items)
    val command = checkNotNull(pending)
    fun reject(code: String, reason: String?) {
        saved.put("rejected", rejected.put(command.put("reason", reason).put("code", code)))
        saved.remove("pending")
        store()
    }
    val raw = command.getString("body")
    val body = JSONObject(raw)
    val item = body.getString("itemId")
    if (awaitingCheck) {
        val packages = command.getJSONArray("checkPackages")
        val expected = PreparationItem(item, body.getString("unit"), List(packages.length(), packages::getString))
        val conflict = expected.conflict(recorded, items)
        if (conflict != null) {
            reject("local_conflict", conflict)
            return view(items)
        }
    }
    currentCoroutineContext().ensureActive()
    return withContext(NonCancellable) {
        checkSession()
        if (awaitingCheck) {
            command.remove("checkPackages")
            store()
        }
        val receipt = try {
            wifi.request(settings.origin, path, "POST", token = session,
                idempotencyKey = command.getString("key"), rawBody = raw)
        } catch (failure: ApiRejected) {
            if (failure.status == 400 || failure.status == 409 ||
                (failure.status == 404 && body.has("observationEventId"))) {
                reject(failure.code, failure.message)
            }
            throw failure
        }
        check(receipt.getString("operationId") == operation && receipt.getString("authorId") == author &&
            receipt.getString("versionId") == version && receipt.getString("startAuthorizationId") == start &&
            receipt.getString("itemId") == item)
        if (body.has("observationEventId")) {
            check(receipt.getString("observationEventId") == body.getString("observationEventId") &&
                receipt.getInt("stepNumber") == body.getInt("stepNumber"))
        }
        val event = receipt.getString("eventId")
        UUID.fromString(event)
        Instant.parse(receipt.getString("receivedAt"))
        saved.put("confirmed", confirmed.put(command.put("receipt", receipt)))
        saved.remove("pending")
        store()
        view(emptyList())
    }
}
