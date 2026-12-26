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

internal data class ModeGap(val event: String, val item: String, val number: Int, val type: String)

internal fun JSONObject.additions(): List<JSONObject> {
    if (!has("modeAdditions")) return emptyList()
    val steps = getJSONObject("observation").getJSONArray("steps")
    val seen = mutableSetOf<Int>()
    return getJSONArray("modeAdditions").objects().onEach {
        val n = it.get("stepNumber") as? Int ?: throw JSONException("stepNumber")
        require(n in 1..steps.length() && seen.add(n) && !steps.getJSONObject(n - 1).has("mode"))
        require(it.field("authorId") == field("authorId"))
        it.field("mode")
        it.field("occurredAt")
    }
}

internal fun JSONObject.modeGaps(author: String, version: String, start: String): List<ModeGap> {
    if (field("authorId") != author) return emptyList()
    val fact = getJSONObject("observation")
    require(fact.field("versionId").equals(version, true) && fact.field("startAuthorizationId").equals(start, true))
    val added = additions().map { it.getInt("stepNumber") }.toSet()
    return fact.getJSONArray("steps").objects().mapIndexedNotNull { i, step ->
        if (step.has("mode") || i + 1 in added) null
        else ModeGap(field("eventId"), fact.field("itemId").lowercase(), i + 1, step.field("type"))
    }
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
            for (addition in row.additions()) {
                add("Дополнение шага ${addition.getInt("stepNumber")} · ${addition.field("mode")}")
                add("Внёс ${addition.field("authorId")} · ${addition.field("occurredAt")}")
            }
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
