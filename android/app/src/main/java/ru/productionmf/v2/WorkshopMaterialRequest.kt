package ru.productionmf.v2

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.StateFlow
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.util.UUID
import javax.net.ssl.SSLException

internal data class MaterialRequestTarget(
    val orderId: String, val versionId: String, val operationId: String, val workshopId: String,
)
internal data class RequestedMaterial(val itemId: String, val quantity: String, val unit: String)
internal data class MaterialRequestReceipt(val at: String, val materials: List<RequestedMaterial>)

internal suspend fun workshopMaterialRequest(
    wifi: WifiApi, settings: ServerSettings, token: String, target: MaterialRequestTarget, key: String?,
): MaterialRequestReceipt? {
    wifi.confirm(settings)
    val path = "/production-orders/${target.orderId}/material-request"
    val response = try {
        if (key == null) wifi.request(settings.origin, path, token = token)
        else wifi.request(settings.origin, path, "POST", JSONObject().put("baseVersionId", target.versionId),
            token = token, idempotencyKey = key)
    } catch (rejected: ApiRejected) {
        if (key == null && rejected.status == 404 && rejected.code == "not_found") return null
        throw rejected
    }
    if (response.getString("orderId") != target.orderId || response.getString("versionId") != target.versionId ||
        response.getString("operationId") != target.operationId || response.getString("workshopId") != target.workshopId
    ) throw JSONException("Несовпадение контекста квитанции")
    val materials = response.getJSONArray("materials")
    return MaterialRequestReceipt(response.getString("at"), List(materials.length()) { index ->
        val row = materials.getJSONObject(index)
        RequestedMaterial(row.getString("itemId"), row.getString("quantity"), row.getString("unit"))
    })
}

@Composable
internal fun MaterialRequestDialog(
    target: MaterialRequestTarget, networkChanges: StateFlow<Long>, network: Long, available: Boolean,
    request: suspend (MaterialRequestTarget, String?) -> MaterialRequestReceipt?, close: () -> Unit,
) {
    var unresolvedKey by remember(target) { mutableStateOf<String?>(null) }
    var pending by remember(target, network) { mutableStateOf<String?>(null) }
    var receipt by remember(target, network) { mutableStateOf<MaterialRequestReceipt?>(null) }
    var canSend by remember(target, network) { mutableStateOf(false) }
    var message by remember(target, network) { mutableStateOf("") }
    var reading by remember(target, network) { mutableStateOf(true) }

    LaunchedEffect(target, network, pending, reading) {
        if (networkChanges.value != network || (pending == null && (!reading || unresolvedKey != null))) {
            return@LaunchedEffect
        }
        val key = pending
        canSend = false
        message = if (key == null) "Загрузка квитанции…" else "Отправка запроса…"
        try {
            val result = request(target, key)
            currentCoroutineContext().ensureActive()
            if (networkChanges.value != network) return@LaunchedEffect
            receipt = result
            if (key != null) unresolvedKey = null
            canSend = result == null && key == null
            message = if (result == null) "Подтверждённая квитанция не найдена." else ""
        } catch (rejected: ApiRejected) {
            currentCoroutineContext().ensureActive()
            if (networkChanges.value != network) return@LaunchedEffect
            if (key != null && rejected.status in 400..499 && rejected.status != 408 && rejected.status != 429) {
                unresolvedKey = null
            }
            if (rejected.status in listOf(401, 403) || (key != null && rejected.status == 404)) {
                receipt = null
                unresolvedKey = null
                message = "Операция или доступ к ней больше недоступны."
            } else message = rejected.message.orEmpty()
        } catch (_: ServerScopeChanged) {
            currentCoroutineContext().ensureActive()
            if (networkChanges.value != network) return@LaunchedEffect
            close()
        } catch (_: SSLException) {
            message = "Не удалось подтвердить подлинность HTTPS-сервера."
        } catch (_: IOException) {
            message = "Не удалось получить ответ по Wi-Fi."
        } catch (_: JSONException) {
            message = "Не удалось прочитать квитанцию."
        }
        currentCoroutineContext().ensureActive()
        if (networkChanges.value != network) return@LaunchedEffect
        reading = false
        pending = null
    }

    val uncertain = unresolvedKey != null
    AlertDialog(
        onDismissRequest = { if (!uncertain) close() },
        title = { Text("Запрос материалов для замеса") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                if (!available) Text("Ожидание актуальной очереди участка…")
                else {
                    if (message.isNotEmpty()) Text(message)
                    if (uncertain && pending == null) Text("Квитанция не получена. Повтор использует исходный ключ.")
                    receipt?.let { saved ->
                        Text("Запрос принят · ${saved.at}")
                        saved.materials.forEach { Text("${it.itemId} · ${it.quantity} ${it.unit}") }
                    }
                }
            }
        },
        confirmButton = {
            if (available && pending == null && receipt == null && (!reading || uncertain)) {
                OutlinedButton(onClick = {
                    if (networkChanges.value == network) {
                        if (canSend || uncertain) {
                            val key = unresolvedKey ?: UUID.randomUUID().toString()
                            unresolvedKey = key
                            pending = key
                        } else reading = true
                    }
                }) {
                    Text(when {
                        uncertain -> "Повторить отправку"
                        canSend -> "Отправить запрос"
                        else -> "Проверить квитанцию"
                    })
                }
            }
        },
        dismissButton = { OutlinedButton(enabled = !uncertain, onClick = close) { Text("Закрыть") } },
    )
}
