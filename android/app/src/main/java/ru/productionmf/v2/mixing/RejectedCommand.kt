package ru.productionmf.v2

import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue

internal data class RejectedCommand(val summary: String, val reason: String, val key: String, val body: String)

@Composable
internal fun RejectedCommands(entries: List<RejectedCommand>) {
    for (entry in entries) {
        var expanded by remember(entry) { mutableStateOf(false) }
        Text(entry.summary)
        Text("Причина отказа")
        Text(entry.reason)
        OutlinedButton(onClick = { expanded = !expanded }) {
            Text(if (expanded) "Скрыть оригинал" else "Показать оригинал")
        }
        if (expanded) {
            Text("Ключ команды ${entry.key}")
            Text(entry.body)
        }
    }
}
