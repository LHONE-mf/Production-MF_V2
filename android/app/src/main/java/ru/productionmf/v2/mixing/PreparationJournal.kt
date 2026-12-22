package ru.productionmf.v2

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException

private const val unavailable = "Наблюдения подготовки недоступны."

private fun JSONObject.field(name: String) =
    (get(name) as? String)?.takeIf { it.isNotBlank() } ?: throw JSONException(name)

internal fun preparationSteps(steps: List<Pair<String, String?>>): String {
    require(steps.isNotEmpty())
    return steps.mapIndexed { index, (type, mode) ->
        "${index + 1}. $type · ${mode ?: "Режим не указан"}"
    }.joinToString("\n")
}

internal fun preparationMasses(before: String, after: String, unit: String): String {
    val decimal = Regex("""(0|[1-9][0-9]*)(\.[0-9]+)?""")
    require(decimal.matches(before) && decimal.matches(after))
    return "До первого шага: $before $unit\nПосле последнего: $after $unit"
}

private fun preparationLines(data: JSONObject, operation: String, version: String): List<String> {
    require(data.field("operationId") == operation && data.field("versionId") == version)
    val start = data.field("startAuthorizationId")
    val rows = data.getJSONArray("observations").objects()
    if (rows.isEmpty()) return listOf("Записей нет. Применимость подготовки не определена по этому ответу.")
    return buildList {
        add("Запуск $start")
        add("Версия ПЗ $version")
        for (row in rows) {
            val fact = row.getJSONObject("observation")
            require(fact.field("startAuthorizationId").equals(start, ignoreCase = true) &&
                fact.field("versionId").equals(version, ignoreCase = true))
            add("Компонент ${fact.field("itemId")}")
            add("Автор ${row.field("authorId")} · ${fact.field("occurredAt")}")
            add(preparationMasses(fact.field("massBefore"), fact.field("massAfter"), fact.field("unit")))
            add(preparationSteps(fact.getJSONArray("steps").objects().map {
                it.field("type") to if (it.has("mode")) it.field("mode") else null
            }))
        }
    }
}

@Composable
internal fun PreparationJournal(operation: String, version: String, read: suspend (String) -> JSONObject) {
    var lines by remember(operation, version) { mutableStateOf(listOf("Загрузка наблюдений…")) }
    LaunchedEffect(operation, version) {
        val result = try {
            preparationLines(read(operation), operation, version)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: IllegalStateException) {
            listOf(unavailable)
        } catch (_: IOException) {
            listOf(unavailable)
        } catch (_: JSONException) {
            listOf(unavailable)
        } catch (_: IllegalArgumentException) {
            listOf(unavailable)
        }
        currentCoroutineContext().ensureActive()
        lines = result
    }
    Text("Подготовка компонентов", style = MaterialTheme.typography.titleMedium)
    Text("Исходные наблюдения не подтверждают завершение подготовки.")
    lines.forEach { Text(it) }
}
