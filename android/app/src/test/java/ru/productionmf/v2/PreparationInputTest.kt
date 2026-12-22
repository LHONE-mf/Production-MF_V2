package ru.productionmf.v2

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PreparationInputTest {
    private val source = PreparationInput("18,000000000000000001", "0",
        listOf(PreparationStep("Просеивание", "1 мм"), PreparationStep("Сушка")))

    @Test fun exactDecimalAndOptionalMode() {
        assertTrue(source.valid())
        assertTrue(source.copy(before = "0", after = "1.20").valid())
        assertTrue(source.copy(before = "1".repeat(36)).valid())
    }

    @Test fun bothMassesMustBePlainDecimals() {
        for (invalid in listOf("", "01", " 1", "1e2", "1.", "-1", "1,2.0", "1".repeat(37))) {
            assertFalse(source.copy(before = invalid).valid())
            assertFalse(source.copy(after = invalid).valid())
        }
    }

    @Test fun everyStepHasTypeAndNoInventedMode() {
        assertFalse(source.copy(steps = emptyList()).valid())
        for (invalid in listOf(" ", "\u0000", "x".repeat(501))) {
            assertFalse(source.copy(steps = source.steps + PreparationStep(invalid)).valid())
            assertFalse(source.copy(steps = listOf(PreparationStep("Сушка", invalid))).valid())
        }
        assertTrue(source.copy(steps = listOf(PreparationStep("Сушка", "x".repeat(500)))).valid())
    }

    @Test fun onlyTheSameUnrecordedComponentAndPackagesMatch() {
        val item = PreparationItem("a", "kg", listOf("1", "2"))
        val other = item.copy(id = "b")
        assertTrue(item.conflict(emptySet(), listOf(other, item)) == null)
        assertTrue(item.conflict(setOf("a"), listOf(other))!!.contains("уже записано"))
        for (changed in listOf(other, item.copy(unit = "г"), item.copy(packages = listOf("1", "3")))) {
            assertTrue(item.conflict(emptySet(), listOf(changed))!!.contains("резерв"))
        }
    }
}
