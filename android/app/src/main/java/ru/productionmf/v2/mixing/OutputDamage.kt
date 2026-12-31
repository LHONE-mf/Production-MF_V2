package ru.productionmf.v2

import android.net.Uri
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
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.util.UUID

private const val path = "/inventory/output-damage"

internal fun outputDamageOwner(settings: ServerSettings, author: String, code: String) =
    "${settings.scope}:${settings.deviceId}:$author:output:$code"

internal suspend fun outputDamage(
    wifi: WifiApi, vault: Vault, settings: ServerSettings, token: String, author: String,
    code: String, report: JSONObject?,
): JSONObject {
    wifi.confirm(settings)
    val owner = outputDamageOwner(settings, author, code)
    if (report == null) {
        vault.pendingDamage(owner)?.let {
            val pending = JSONObject(it)
            val me = wifi.request(settings.origin, "/me", token = token)
            val employee = me.getJSONObject("employee")
            val assigned = me.getJSONArray("workshops").objects().any { row ->
                row.getString("workshopId") == pending.getString("workshopId")
            }
            if (!assigned || employee.getString("employeeId") != author || !canReadWorkshopQueue(employee.getString("role")) ||
                vault.session() != token) {
                throw ApiRejected(403, "permission_denied", "Нет доступа к участку. Запись сохранена для повтора.")
            }
            return pending
        }
        return wifi.request(settings.origin, "$path?packageCode=${Uri.encode(code)}", token = token)
            .also { require(it.getString("packageCode") == code) }
    }
    val key = report.getString("key")
    require(report.getString("packageCode") == code && vault.session() == token)
    val body = JSONObject()
    val fields = mutableListOf("quality_hold_recorded", key, author, settings.deviceId)
    for (name in listOf("positionId", "locationId", "sourceId", "quantity", "reason", "lotId", "handlingUnitId", "packageCode", "unit")) {
        fields.add(report.getString(name))
        body.put(name, fields.last())
    }
    body.put("deviceSignature", DeviceIdentity.signBytes(settings.deviceId, fields.joinToString("\u0000").toByteArray()))
    val data = report.toString()
    vault.rememberDamage(owner, data)
    try {
        val ack = wifi.request(settings.origin, path, "POST", body, token, key)
        require(ack.getString("eventId") == key && ack.getString("processingStatus") == "applied")
        vault.finishDamage(owner, data)
        return ack
    } catch (failure: ApiRejected) {
        if (failure.status == 400 || failure.code == "stock_conflict") vault.finishDamage(owner, data)
        throw failure
    }
}

@Composable
internal fun OutputDamageButton(send: suspend (String, JSONObject?) -> JSONObject) {
    var open by remember { mutableStateOf(false) }
    OutlinedButton(onClick = { open = true }) { Text("Повреждение выпуска") }
    if (!open) return
    val scope = rememberCoroutineScope()
    var code by remember { mutableStateOf("") }
    var reason by remember { mutableStateOf("") }
    var target by remember { mutableStateOf<JSONObject?>(null) }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf("") }
    val row = target
    val retry = row?.has("key") == true
    AlertDialog(onDismissRequest = { if (!busy) open = false }, title = { Text("Повреждение всей упаковки") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                OutlinedTextField(code, { code = it }, enabled = !busy && row == null, label = { Text("Код упаковки") })
                if (row != null) {
                    Text("Партия ${row.getString("lotNumber")} · ${row.getString("workshop")} / ${row.getString("location")}")
                    Text("Целиком · ${row.getString("quantity")} ${row.getString("unit")}")
                    OutlinedTextField(reason, { reason = it }, enabled = !busy && !retry, label = { Text("Опишите повреждение") })
                }
                Text(message)
            }
        },
        dismissButton = { OutlinedButton(enabled = !busy, onClick = { open = false }) { Text("Закрыть") } },
        confirmButton = {
            OutlinedButton(enabled = !busy && code.isNotBlank() && (row == null || reason.isNotBlank() && reason.length <= 400),
                onClick = {
                    busy = true
                    scope.launch {
                        try {
                            if (row == null) {
                                val found = send(code, null)
                                target = found
                                reason = found.optString("reason")
                                message = if (found.has("key")) "Подтвердите повтор прежней записи" else "Сверьте место и количество"
                            } else {
                                val report = if (retry) row else JSONObject(row.toString()).put("key", UUID.randomUUID().toString()).put("reason", reason)
                                send(code, report)
                                target = null
                                code = ""
                                message = "Повреждение зарегистрировано. Вся упаковка изолирована."
                            }
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (failure: Exception) {
                            target = null
                            message = if (failure is ApiRejected) failure.message.orEmpty() else "Нет подтверждения. Повторите поиск по тому же коду."
                        } finally {
                            busy = false
                        }
                    }
                }) { Text(if (row == null) "Найти выпуск" else if (retry) "Повторить отправку" else "Подтверждаю повреждение всей упаковки") }
        })
}
