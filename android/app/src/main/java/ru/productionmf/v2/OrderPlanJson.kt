package ru.productionmf.v2

import org.json.JSONArray
import org.json.JSONObject
import java.time.LocalDate

internal const val orderDraftEnvelope = 3

// JSON.stringify-compatible escaping followed by UTF-16 key ordering, shared with the server.
internal fun canonicalOrderPlan(value: Any?): String = when (value) {
    is JSONObject -> value.keys().asSequence().sorted().joinToString(",", "{", "}") { name ->
        jsonString(name) + ":" + canonicalOrderPlan(value.get(name))
    }
    is JSONArray -> (0 until value.length()).joinToString(",", "[", "]") { canonicalOrderPlan(value.get(it)) }
    is String -> jsonString(value)
    is Boolean, is Int, is Long -> value.toString()
    null, JSONObject.NULL -> "null"
    else -> throw IllegalArgumentException("Числа в плане задаются десятичными строками, кроме числа замесов")
}

private fun jsonString(value: String) = buildString {
    append('"')
    for (char in value) {
        append(when (char) {
            '"' -> "\\\""
            '\\' -> "\\\\"
            '\b' -> "\\b"
            '\u000c' -> "\\f"
            '\n' -> "\\n"
            '\r' -> "\\r"
            '\t' -> "\\t"
            else -> if (char < ' ') "\\u" + char.code.toString(16).padStart(4, '0') else char.toString()
        })
    }
    append('"')
}

private val orderQuantity = Regex("([1-9][0-9]*(\\.[0-9]+)?|0\\.[0-9]*[1-9][0-9]*)")
private val orderDecimal = Regex("-?(0|[1-9][0-9]*)(\\.[0-9]+)?")

// Keep malformed input out of the signed queue. Completeness and business rules are checked on the server.
internal fun validateOrderDraftWire(plan: JSONObject) {
    fun check(row: JSONObject, field: String, test: (String) -> Boolean) {
        if (row.has(field)) require(test(row.getString(field))) { "Проверьте поле плана «$field»" }
    }
    fun text(row: JSONObject, limits: Map<String, Int>) {
        for ((field, max) in limits) check(row, field) {
            it.isNotBlank() && it.length <= max && '\u0000' !in it && Charsets.UTF_8.newEncoder().canEncode(it)
        }
    }
    fun quantity(row: JSONObject, field: String) = check(row, field) { it.length <= 36 && orderQuantity.matches(it) }
    fun rows(group: JSONObject?, name: String) = group?.optJSONArray(name)?.objects().orEmpty()

    plan.optJSONObject("source")?.let { source ->
        for (field in listOf("cardId", "versionId", "orderId")) check(source, field, ::validUuid)
    }
    check(plan, "dueDate") { it.length == 10 && runCatching { LocalDate.parse(it).toString() == it }.getOrDefault(false) }
    plan.optJSONObject("result")?.let { result ->
        check(result, "itemId", ::validUuid)
        quantity(result, "quantity")
        text(result, mapOf("unit" to 32, "format" to 80))
    }
    val requirements = plan.optJSONObject("requirements")
    requirements?.let { text(it, mapOf("construction" to 1000)) }
    for (stage in rows(requirements, "operations")) text(stage, mapOf("stage" to 80, "requirements" to 2500))
    require(rows(requirements, "stageDependencies").size <= 190) { "Слишком много зависимостей стадий" }
    for (edge in rows(requirements, "stageDependencies")) text(edge, mapOf("predecessor" to 80, "successor" to 80))
    val outputs = rows(requirements, "mixOutputs")
    require(outputs.size <= 32) { "Слишком много видов замеса" }
    for (output in outputs) {
        text(output, mapOf("mixType" to 80, "toleranceText" to 1000))
        check(output, "itemId", ::validUuid)
        require(!output.has("qcRequired") || output.opt("qcRequired") is Boolean) { "Проверьте обязательность ОТК" }
    }
    for (material in rows(requirements, "materials")) {
        check(material, "itemId", ::validUuid)
        quantity(material, "quantityPerBatch")
    }
    for (row in rows(requirements, "targets") + rows(requirements, "criteria")) {
        text(row, mapOf("field" to 100, "unit" to 32, "method" to 250))
        check(row, "value") { it.length <= 36 && orderDecimal.matches(it) }
    }
    val route = plan.optJSONObject("route")
    for (batch in rows(route, "batches")) {
        if (batch.has("count")) require(batch.getInt("count") in 1..1_000_000) { "Проверьте число замесов" }
        text(batch, mapOf("unit" to 32, "mixType" to 80))
        quantity(batch, "mass")
    }
    for (row in rows(route, "needs") + rows(route, "selections")) {
        check(row, "itemId", ::validUuid)
        check(row, "positionId", ::validUuid)
        text(row, mapOf("unit" to 32))
        quantity(row, "quantity")
    }
}
