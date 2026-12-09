package ru.productionmf.v2

import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.util.UUID

internal enum class StartAction { Open, Check, Confirm }

internal data class LiveStart(val requestId: String, val token: String)

internal data class StartView(
    val quantity: String,
    val unit: String,
    val pending: Boolean,
    val started: Boolean,
    val live: LiveStart? = null,
    val freshConfirmation: Boolean = false,
)

internal suspend fun criticalStart(
    wifi: WifiApi, vault: Vault, settings: ServerSettings, session: String, author: String,
    operationId: String, action: StartAction, live: LiveStart?,
): StartView {
    wifi.confirm(settings)
    val path = "/operations/$operationId/critical-start"
    val context = wifi.request(settings.origin, path, token = session)
    val version = context.getString("versionId")
    val quantity = context.getString("requestedQuantity")
    val unit = context.getString("unit")
    val address = listOf(operationId, version).joinToString(":")
    val saved = vault.criticalStart(settings, author, address) ?: JSONObject()
    fun store() = vault.saveCriticalStart(settings, session, author, address, saved)
    fun view(current: LiveStart? = null) = StartView(quantity, unit, saved.has("pending"),
        saved.optBoolean("started"), current)

    if (action == StartAction.Open || saved.optBoolean("started")) return view()

    val pending = saved.optJSONObject("pending")
    val confirmation = pending?.getBoolean("confirmation") ?: (action == StartAction.Confirm)
    val command = pending ?: run {
        val body = JSONObject().put("versionId", version)
        if (confirmation) {
            val grant = checkNotNull(live)
            body.put("startAuthorizationId", saved.getString("authorization"))
                .put("startRequestId", grant.requestId).put("confirmationToken", grant.token)
        } else {
            body.put("requestedQuantity", quantity).put("unit", unit)
            if (saved.has("authorization")) body.put("existingAuthorizationId", saved.getString("authorization"))
        }
        JSONObject().put("id", UUID.randomUUID().toString()).put("confirmation", confirmation).put("body", body.toString())
            .also { saved.put("pending", it); store() }
    }

    val route = if (!confirmation) path else if (pending == null) "$path/confirm" else "$path/confirm?recover=true"
    val result = try {
        check(vault.session() == session)
        wifi.request(settings.origin, route, "POST", token = session,
            idempotencyKey = command.getString("id"), rawBody = command.getString("body"))
    } catch (failure: ApiRejected) {
        if (failure.code != "start_confirmation_pending" && failure.status in listOf(400, 404, 409)) {
            saved.remove("pending")
            store()
        }
        throw failure
    }
    saved.remove("pending")
    saved.put("authorization", result.getString("startAuthorizationId"))
    if (confirmation) saved.put("started", true)
    store()
    val confirmationToken = result.optString("confirmationToken")
    return view(if (!confirmation && pending == null && !result.getBoolean("replayed") && confirmationToken.isNotEmpty()) {
        LiveStart(command.getString("id"), confirmationToken)
    } else null).copy(freshConfirmation = confirmation && !result.getBoolean("replayed"))
}

@Composable
internal fun CriticalStartControls(
    operationId: String,
    stage: String,
    run: suspend (String, StartAction, LiveStart?) -> StartView,
) {
    var view by remember(operationId) { mutableStateOf<StartView?>(null) }
    var working by remember(operationId) { mutableStateOf(false) }
    var error by remember(operationId) { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val current = view
    if (current != null) Text("Партия: ${current.quantity} ${current.unit}")
    if (current?.started == true) {
        Text(if (current.freshConfirmation) "Старт подтверждён" else "Подтверждение старта уже зарегистрировано")
        return
    }
    error?.let { Text(it) }
    val label = when {
        current == null -> "Параметры запуска · $stage"
        current.pending -> "Восстановить квитанцию"
        current.live != null -> "Подтвердить старт онлайн"
        else -> "Проверить допуск онлайн"
    }
    OutlinedButton(enabled = !working, onClick = {
        working = true
        error = null
        val action = when {
            current == null -> StartAction.Open
            current.live != null -> StartAction.Confirm
            else -> StartAction.Check
        }
        view = current?.copy(live = null)
        scope.launch {
            try {
                view = run(operationId, action, current?.live)
                if (current?.pending == true && view?.started == false) {
                    error = "Квитанция восстановлена. Для старта нужна свежая проверка."
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                if (failure !is ApiRejected || failure.code != "start_confirmation_pending") view = null
                error = failure.message ?: "Не удалось получить ответ сервера"
            } finally {
                working = false
            }
        }
    }) { Text(label) }
}
