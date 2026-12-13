package ru.productionmf.v2

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ConsumptionInputTest {
    private val source = ReservedPackage("r", "p", "l", "u", "A", "B", "18", "kg", true)

    @Test fun exactMassAndOriginalReason() {
        val input = checkNotNull(ConsumptionInput.read("v", source, "2,00", "16,000", "2,0", "Просеивание"))
        assertEquals("16.000", input.quantity)
        assertEquals("2.0", input.loss)
        assertEquals("2.00", input.remaining)
        assertEquals("Просеивание", input.lossReason)
        assertEquals("0", input.reservedAfter)
        assertEquals("0.000000000000000001",
            ConsumptionInput.read("v", source, "2", "16", "1.999999999999999999", "A")?.reservedAfter)
        assertNull(ConsumptionInput.read("v", source, "2", "16", "2.000000000000000001", "A"))
    }

    @Test fun invalidLossCannotBecomeNoLoss() {
        for (reason in listOf("", "  ", "\uFEFF", "A\u0000", "A".repeat(501))) {
            assertNull(ConsumptionInput.read("v", source, "2", "16", "2", reason))
        }
        for (value in listOf("", "-2", "0", "0.00", "2e0", "2..0")) {
            assertNull(ConsumptionInput.read("v", source, "2", "16", value, "A"))
        }
        assertNull(ConsumptionInput.read("v", source.copy(unit = "l"), "2", "16", "2", "A"))
        assertEquals("0", ConsumptionInput.read("v", source, "2")?.reservedAfter)
        assertEquals("2", ConsumptionInput.read("v", source, "4", "16")?.reservedAfter)
    }
}
