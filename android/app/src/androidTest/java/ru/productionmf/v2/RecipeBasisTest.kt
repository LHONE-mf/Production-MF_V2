package ru.productionmf.v2

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class RecipeBasisTest {
    @Test fun labelUsesTheCardVersionAndNeverInfersABatch() {
        val version = JSONObject("""{"recipeBasis":{"mass":"1","unit":"кг"}}""")
        assertEquals("Норма на 1 кг", recipeNormLabel(version))
        assertEquals("Норма · базовая масса не указана", recipeNormLabel(JSONObject()))
        assertEquals("Норма · базовая масса не указана", recipeNormLabel(JSONObject("""{"recipeBasis":{"mass":null}}""")))
    }
}
