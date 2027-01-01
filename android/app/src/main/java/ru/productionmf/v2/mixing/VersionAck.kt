package ru.productionmf.v2

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.util.UUID

internal data class AckView(
    val author: String, val settings: ServerSettings,
    val evidence: String?, val pending: String?, val history: List<String>, val choices: List<String> = emptyList(),
)

internal fun ackDetails(data: JSONObject): String = buildString {
    val diff = data.getJSONObject("diff")
    val decision = data.getJSONObject("decision")
    val projection = diff.getJSONObject("projection")
    appendLine("ПЗ ${data.getString("orderId")} · назначение №${data.getInt("assignmentRevision")}")
    appendLine("Действует ${diff.getString("baseVersionId")}")
    appendLine("Предложено ${diff.getString("proposalId")}")
    val target = when (diff.getString("field")) {
        "viscosityTarget" -> true
        "nextInstruction" -> false
        else -> error("Неизвестное изменение")
    }
    appendLine(if (target) "Цель вязкости замеса" else "Инструкция · ${diff.getString("nextStage")}")
    appendLine("Было · ${if (diff.has("before")) canonicalOrderPlan(diff.get("before")) else "не задано"}")
    appendLine("Стало · ${canonicalOrderPlan(diff.get("after"))}")
    appendLine("Причина · ${decision.getString("reason")}")
    appendLine("Автор ${decision.getString("authorId")} · ${decision.getString("proposedAt")}")
    appendLine(when (decision.getString("action")) {
        "approve" -> "Утверждено технологом"
        "force_approve" -> "Форсировано начальником"
        else -> error("Нет утверждения")
    })
    appendLine("${decision.getString("approvedBy")} · ${decision.getString("approvedAt")}")
    (decision.opt("decisionReason") as? String)?.let { appendLine(it) }
    decision.optJSONObject("applicability")?.let {
        check(it.getString("continuation") == "current_cycle")
        when (it.getString("kind")) {
            "planned" -> appendLine("Плановая правка · разрешено продолжить текущий цикл")
            "noncritical" -> {
                check(it.getString("errorId").isNotBlank())
                appendLine("Исправление некритической ошибки · разрешён только текущий цикл. Новые циклы запрещены.")
            }
            else -> error("Нет разрешения продолжить цикл")
        }
        appendLine("Обоснование · ${it.getString("reason")}")
    } ?: appendLine("Применимость не подтверждена")
    val source = diff.optJSONObject("viscosity")
    check(diff.has("viscosity") && (!target || source == null))
    if (target) appendLine("Цель изменена. Нужен новый фактический замер вязкости.")
    else if (source == null) appendLine("Нет применимого замера вязкости.")
    else {
        appendLine("Применимый замер вязкости · ${source.getString("measurementId")}")
        (source.opt("correctionId") as? String)?.let { appendLine("Последняя правка · $it") }
    }
    if (target) appendLine("Для передачи по новой цели заново измерьте все четыре показателя и массу суспензии.")
    else appendLine("Предварительно не хватает при переходе · ${projection.getJSONArray("missingIfApplied")}")
    appendLine("Граница фактов запуска ${projection.getString("startAuthorizationId")}")
    for (fact in data.getJSONArray("facts").objects()) {
        appendLine("${fact.getString("kind")} · ${fact.getString("receivedAt")}")
        appendLine(fact.getString("eventId"))
        (fact.opt("measurementId") as? String)?.let { appendLine("Замер · $it") }
        (fact.opt("correctionId") as? String)?.let { appendLine("Правка · $it") }
        appendLine("SHA-256 ${fact.getString("hash")}")
    }
}

internal const val APPLY_VERSION = "operation_version_apply"
internal data class AckConfirmation(val view: AckView, val reason: String, val completed: String, val apply: Boolean = false)

private fun signedAck(evidence: JSONObject, permit: OfflinePermit, confirmation: AckConfirmation): String {
    val (_, reason, completed, apply) = confirmation
    require(reason.validReason() && completed.isNotBlank() && completed.length <= 1000 && '\u0000' !in completed)
    val diff = evidence.getJSONObject("diff")
    val payload = JSONObject().put("operationId", diff.getString("operationId")).put("versionId", diff.getString("proposalId"))
        .put("reason", reason).put("completed", completed).put("evidence", evidence)
    require(!apply || diff.getString("field") == "viscosityTarget")
    val event = JSONObject().put("envelopeVersion", 1).put("type", if (apply) APPLY_VERSION else "operation_version_acknowledged")
        .put("eventId", UUID.randomUUID().toString()).put("authorId", permit.author).put("deviceId", permit.deviceId)
        .put("versionId", diff.getString("baseVersionId"))
        .put("startAuthorizationId", diff.getJSONObject("projection").getString("startAuthorizationId"))
        .put("occurredAt", Instant.ofEpochMilli(permit.issuedAt).toString())
        .put("offlineProof", JSONObject().put("signedPermit", permit.signature).put("anchorId", permit.id)
            .put("elapsedMillis", 0).put("bootMarker", permit.anchor.boot))
        .put("dependencies", JSONArray()).put("files", JSONArray()).put("payload", payload)
    val signature = DeviceIdentity.signBytes(permit.deviceId, canonicalOrderPlan(event).toByteArray())
    return canonicalOrderPlan(event.put("deviceSignature", signature)).also {
        if (!it.fitsSyncEnvelope()) throw ApiRejected(413, "ack_size",
            "Подтверждение занимает ${it.toByteArray().size} байт при лимите 49 152. Ничего не отправлено.")
    }
}

internal fun verifyAckReceipt(body: String, receipt: JSONObject) {
    val event = JSONObject(body)
    val payload = event.getJSONObject("payload")
    for (field in listOf("eventId", "authorId", "deviceId", "startAuthorizationId")) {
        check(receipt.get(field) == event.getString(field))
    }
    check(receipt.get("baseVersionId") == event.getString("versionId") &&
        receipt.get("operationId") == payload.getString("operationId") &&
        receipt.get("proposalId") == payload.getString("versionId") &&
        receipt.get("applied") == (event.getString("type") == APPLY_VERSION) && receipt.get("originalHash") == sourceChecksum(body))
    Instant.parse(receipt.getString("receivedAt"))
}

private fun JSONObject.ackHistory() = (optJSONArray("records") ?: JSONArray()).objects().asReversed().map {
    val event = JSONObject(it.getString("body"))
    val result = if (it.optJSONObject("receipt")?.opt("applied") == true) "Версия применена сервером."
        else if (it.has("receipt")) "Сохранено сервером. Версия не применена."
        else "Отклонено · " + it.getString("rejection")
    "$result\nВерсия ${event.getJSONObject("payload").getString("versionId")} · событие ${event.getString("eventId")}"
}

internal suspend fun versionAck(
    wifi: WifiApi, vault: Vault, settings: ServerSettings, token: String, author: String,
    operation: QueueOperation?, confirmation: AckConfirmation?, clock: () -> PermitClock,
): AckView = submissionLock.withLock {
    val network = wifi.networkChanges.value
    fun active() {
        check(network == wifi.networkChanges.value && vault.settings() == settings && vault.session() == token)
        check(OfflinePermit.restore(settings, checkNotNull(vault.activePermit(token))).author == author)
    }
    active()
    wifi.confirm(settings)
    val employee = wifi.request(settings.origin, "/me", token = token).getJSONObject("employee")
    check(employee.getString("role") == "operator" && employee.getString("employeeId") == author)
    active()
    val address = "version-acks"
    val journal = vault.criticalStart(settings, author, address) ?: JSONObject()
    // Closed operations disappear from the queue. The personal journal can only replay an existing original.
    if (operation == null && confirmation == null) {
        val entries = journal.keys().asSequence().map { journal.getJSONObject(it) }.toList()
        val choices = entries.mapNotNull { it.opt("pending") as? String }
        return@withLock AckView(author, settings, null, null, entries.flatMap { it.ackHistory() }, choices)
    }
    val id = operation?.operationId ?: JSONObject(checkNotNull(confirmation?.view?.pending))
        .getJSONObject("payload").getString("operationId")
    val path = "/operations/$id/version-acknowledgements"
    val saved = if (journal.has(id)) journal.getJSONObject(id) else JSONObject()
    val records = if (saved.has("records")) saved.getJSONArray("records") else JSONArray()
    fun store() {
        active()
        vault.saveCriticalStart(settings, token, author, address, journal.put(id, saved.put("records", records)))
    }
    fun view(evidence: String? = null): AckView {
        return AckView(author, settings, evidence, saved.opt("pending") as? String, saved.ackHistory())
    }

    // A committed ACK can still be replayed after handoff, when preview is no longer available.
    val pending = if (saved.has("pending")) saved.get("pending") as String else null
    val body = if (pending != null) {
        if (confirmation == null) return@withLock view()
        val selected = confirmation.view
        check(selected.author == author && selected.settings == settings && selected.pending == pending)
        pending
    } else {
        checkNotNull(operation)
        val evidence = try {
            wifi.request(settings.origin, path, token = token)
        } catch (failure: ApiRejected) {
            if (confirmation == null && failure.status == 409 && records.length() > 0) return@withLock view()
            throw failure
        }
        active()
        val diff = evidence.getJSONObject("diff")
        val target = diff.getString("proposalId")
        val base = diff.getString("baseVersionId")
        val projection = diff.getJSONObject("projection")
        check(evidence.get("applied") == false && evidence.getString("orderId") == operation.orderId &&
            diff.getString("operationId") == id && target == evidence.getJSONObject("decision").getString("id") &&
            target != base && projection.getString("startVersionId") == base && projection.getString("requirementsVersionId") == base)
        if (diff.getString("field") != "viscosityTarget" && records.objects().any { it.optJSONObject("receipt")?.getString("proposalId") == target }) return@withLock view()
        val handoff = submissionAddress(id, base, projection.getString("startAuthorizationId"))
        val local = vault.criticalStart(settings, author, handoff)
        if (local != null && (local.has("pending") || local.has("receipt"))) {
            throw ApiRejected(409, "version_stale", "Передача замеса уже сохранена. Проверьте её результат до новой подписи.")
        }
        check(evidence.getJSONObject("decision").getJSONObject("applicability").getString("reason").isNotBlank())
        ackDetails(evidence) // Reject incomplete or unknown evidence before enabling confirmation.
        val current = view(canonicalOrderPlan(evidence))
        if (confirmation == null) return@withLock current
        if (confirmation.view != current) throw ApiRejected(409, "version_stale", "Данные изменились. Откройте сравнение заново.")
        val anchor = clock()
        check(anchor.boot.isNotEmpty())
        val claims = wifi.request(settings.origin, "/auth/offline-permit", "POST", JSONObject().put("bootMarker", anchor.boot),
            token, UUID.randomUUID().toString())
        val permit = OfflinePermit.bind(settings, claims, anchor)
        check(permit.author == author && permit.time(clock()) != null)
        currentCoroutineContext().ensureActive()
        active()
        signedAck(evidence, permit, confirmation).also { saved.put("pending", it) }
    }
    val event = JSONObject(body)
    val payload = event.getJSONObject("payload")
    check(body.fitsSyncEnvelope() && event.getString("authorId") == author && event.getString("deviceId") == settings.deviceId &&
        payload.getString("operationId") == id && (operation == null || payload.getJSONObject("evidence").getString("orderId") == operation.orderId))
    // Commit again on retry. A failed SharedPreferences commit can still be visible in memory.
    store()
    currentCoroutineContext().ensureActive()
    active()
    val record = JSONObject().put("body", body)
    try {
        val receipt = wifi.request(settings.origin, path, "POST", token = token,
            idempotencyKey = event.getString("eventId"), rawBody = body)
        verifyAckReceipt(body, receipt)
        record.put("receipt", receipt)
    } catch (failure: ApiRejected) {
        if (failure.code !in setOf("invalid_request", "version_stale", "quality_restricted", "invalid_offline_proof")) throw failure
        record.put("rejection", failure.message)
    }
    records.put(record)
    saved.remove("pending")
    store()
    view()
}
