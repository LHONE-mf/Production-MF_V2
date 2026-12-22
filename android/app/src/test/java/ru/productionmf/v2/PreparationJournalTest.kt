package ru.productionmf.v2

import org.junit.Assert.assertEquals
import org.junit.Test

class PreparationJournalTest {
    @Test fun exactMassPairIncludesZeroAndOriginalUnit() {
        assertEquals("До первого шага: 1.000000000000000001 кг\nПосле последнего: 0 кг",
            preparationMasses("1.000000000000000001", "0", "кг"))
    }

    @Test(expected = IllegalArgumentException::class)
    fun invalidMassIsNotZero() {
        preparationMasses("1", "unknown", "kg")
    }

    @Test fun orderAndRepeatedStepsRemainDistinctWithoutInventingModes() {
        assertEquals("1. Сушка · 40 °C\n2. Просеивание · Режим не указан\n3. Сушка · 42 °C",
            preparationSteps(listOf("Сушка" to "40 °C", "Просеивание" to null, "Сушка" to "42 °C")))
    }

    @Test(expected = IllegalArgumentException::class)
    fun noStepsCannotBeDisplayedAsAnObservation() {
        preparationSteps(emptyList())
    }
}
