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
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject

@Composable
internal fun VersionAckControls(operation: QueueOperation?, run: suspend (QueueOperation?, AckConfirmation?) -> AckView) {
    val scope = rememberCoroutineScope()
    var view by remember { mutableStateOf<AckView?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    fun request(input: AckConfirmation?) {
        if (busy) return
        busy = true
        error = null
        scope.launch {
            try {
                view = run(operation, input)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                view = null
                error = if (failure is ApiRejected) failure.message else
                    "Нет подтверждённого ответа. Откройте версии снова по Wi-Fi для проверки и повтора."
            } finally {
                busy = false
            }
        }
    }
    OutlinedButton(enabled = !busy, onClick = { request(null) }) { Text(if (operation == null) "Мои подтверждения версий" else "Версии ПЗ · ${operation.stage}") }
    error?.let { Text(it) }
    val current = view ?: return
    key(current) {
        var reason by remember { mutableStateOf("") }
        var completed by remember { mutableStateOf("") }
        val pending = remember { current.pending?.let { JSONObject(it) } }
        val payload = pending?.getJSONObject("payload")
        val details = remember {
            val evidence = payload?.getJSONObject("evidence") ?: current.evidence?.let { JSONObject(it) }
            evidence?.let(::ackDetails)
        }
        AlertDialog(
            onDismissRequest = { if (!busy) view = null },
            title = { Text(operation?.let { "Личное подтверждение · ${it.stage}" } ?: "Личные подтверждения") },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    if (pending?.optString("type") == APPLY_VERSION) Text("Повтор запроса на применение новой цели к текущему замесу.")
                    else Text("Личное подтверждение без применения сохраняет прежнюю версию. Готовность замеса подтверждается отдельно.")
                    Text("Оператор ${current.author}")
                    if (operation == null && pending == null) {
                        if (current.choices.isEmpty() && current.history.isEmpty()) Text("Нет личных подтверждений.")
                        for (body in current.choices) {
                            val event = remember(body) { JSONObject(body) }
                            OutlinedButton(onClick = { view = current.copy(pending = body, choices = emptyList(), history = emptyList()) }) {
                                Text("Открыть оригинал · ${event.getString("occurredAt")} · ${event.getString("eventId")}")
                            }
                        }
                    }
                    if (pending != null && payload != null) {
                        Text("Ожидает квитанции · ${pending.getString("eventId")}")
                        Text("Подписано · ${pending.getString("occurredAt")}")
                        Text(payload.getString("reason"))
                        Text(payload.getString("completed"))
                    }
                    if (details != null) Text(details)
                    if (current.evidence != null) {
                        OutlinedTextField(reason, { if (it.length <= 500) reason = it }, enabled = !busy,
                            label = { Text("Причина подтверждения") })
                        OutlinedTextField(completed, { if (it.length <= 1000) completed = it }, enabled = !busy,
                            label = { Text("Что уже выполнено") })
                        if (JSONObject(current.evidence).getJSONObject("diff").getString("field") == "viscosityTarget") {
                            Text("После полного расхода резерва и сверки остатков можно отдельно применить новую цель. Потребуются новые измерения показателей и массы.")
                            OutlinedButton(enabled = !busy && reason.validReason() && completed.isNotBlank(),
                                onClick = { request(AckConfirmation(current, reason, completed, apply = true)) }) {
                                Text("Лично подписать и применить новую цель к этому замесу")
                            }
                        }
                    }
                    current.history.forEach { Text(it) }
                }
            },
            confirmButton = {
                if (details != null) OutlinedButton(
                    enabled = !busy && (pending != null || (reason.validReason() && completed.isNotBlank())),
                    onClick = { request(AckConfirmation(current, reason, completed)) },
                ) { Text(if (pending == null) "Подтверждаю лично и подписываю" else "Повторить подписанный оригинал") }
            },
            dismissButton = { OutlinedButton(enabled = !busy, onClick = { view = null }) { Text("Закрыть") } },
        )
    }
}
