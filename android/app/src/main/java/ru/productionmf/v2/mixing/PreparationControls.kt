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
import kotlinx.coroutines.launch

@Composable
internal fun PreparationControls(
    operation: String, stage: String, run: suspend (String, PreparationAction) -> PreparationView,
) {
    val scope = rememberCoroutineScope()
    var view by remember { mutableStateOf<PreparationView?>(null) }
    var selected by remember { mutableStateOf<PreparationItem?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    fun request(action: PreparationAction) {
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
                    failure is ApiRejected -> failure.message
                    action == PreparationAction.Open -> "Не удалось открыть подготовку. Проверьте Wi-Fi и назначение."
                    else -> "Нет квитанции подготовки. Откройте подготовку снова по Wi-Fi."
                }
            } finally {
                selected = null
                busy = false
            }
        }
    }
    OutlinedButton(enabled = !busy, onClick = { request(PreparationAction.Open) }) { Text("Подготовка · $stage") }
    error?.let { Text(it) }
    val current = view ?: return
    fun close() { if (!busy) { selected = null; view = null } }
    AlertDialog(
        onDismissRequest = ::close,
        title = { Text("Наблюдение подготовки · $stage") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                val item = selected
                when {
                    current.pending != null -> {
                        Text(if (current.awaitingCheck) "Сохранено на устройстве. Проверка не завершена, запись не отправлена."
                            else "Ответ не получен. Повтор доступен только для исходной команды.")
                        var expanded by remember { mutableStateOf(false) }
                        OutlinedButton(onClick = { expanded = !expanded }) {
                            Text(if (expanded) "Скрыть исходную запись" else "Показать исходную запись")
                        }
                        if (expanded) Text(checkNotNull(current.original))
                        OutlinedButton(enabled = !busy, onClick = {
                            request(PreparationAction.Retry(current.start, current.version, current.pending))
                        }) { Text("Повторить запись подготовки") }
                    }
                    item != null -> PreparationForm(item, busy) {
                        request(PreparationAction.Record(current, item, it))
                    }
                    else -> {
                        current.receipts.forEach { Text("Квитанция подготовки $it") }
                        if (current.items.isNotEmpty()) {
                            Text("Выберите компонент из резерва. Это не означает, что подготовка обязательна.")
                            current.items.forEach { choice ->
                                OutlinedButton(onClick = { selected = choice }) {
                                    Text("Упаковки: " + choice.packages.joinToString())
                                }
                            }
                        } else if (current.receipts.isEmpty()) Text("Нет доступных компонентов для ввода.")
                        RejectedCommands(current.rejected)
                    }
                }
            }
        },
        confirmButton = { OutlinedButton(enabled = !busy, onClick = ::close) { Text("Закрыть") } },
    )
}

@Composable
private fun PreparationForm(item: PreparationItem, busy: Boolean, record: (PreparationInput) -> Unit) {
    var before by remember { mutableStateOf("") }
    var after by remember { mutableStateOf("") }
    var steps by remember { mutableStateOf(listOf(PreparationStep())) }
    Text("Компонент ${item.id}")
    Text("Одна исходная запись на все упаковки компонента. Она не завершает подготовку.")
    OutlinedTextField(before, { before = it }, enabled = !busy, label = { Text("До первого шага, ${item.unit}") })
    OutlinedTextField(after, { after = it }, enabled = !busy, label = { Text("После последнего шага, ${item.unit}") })
    steps.forEachIndexed { index, step ->
        fun update(next: PreparationStep) { steps = steps.toMutableList().apply { set(index, next) } }
        OutlinedTextField(step.type, { update(step.copy(type = it)) }, enabled = !busy,
            label = { Text("Тип обработки · ${index + 1}") })
        OutlinedTextField(step.mode, { update(step.copy(mode = it)) }, enabled = !busy,
            label = { Text("Режим · ${index + 1} (необязательно)") })
    }
    OutlinedButton(enabled = !busy, onClick = { steps = steps + PreparationStep() }) { Text("Добавить шаг") }
    if (steps.size > 1) OutlinedButton(enabled = !busy, onClick = { steps = steps.dropLast(1) }) {
        Text("Убрать последний шаг")
    }
    val input = PreparationInput(before, after, steps)
    OutlinedButton(enabled = !busy && input.valid(), onClick = { record(input) }) {
        Text("Записать наблюдение онлайн")
    }
}
