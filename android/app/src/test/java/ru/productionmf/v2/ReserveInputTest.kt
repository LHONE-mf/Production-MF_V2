package ru.productionmf.v2

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ReserveInputTest {
    private val pack = ReservedPackage("r", "p", "l", "h", "box", "lot", "15", "kg", true)
    private val basis = ReserveBasis("a", 1, 1, "op", "mix", "v", "start", "draw", "17", pack)

    @Test fun noAssumedLossOrExcess() {
        val expense = ReserveInput(basis, "16.00", "1", "")
        assertTrue(expense.valid())
        assertTrue(expense.copy(remaining = "2", amount = "15").valid())
        assertFalse(expense.copy(remaining = "1", amount = "16").valid())
        assertFalse(expense.copy(remaining = "15").valid())
        assertFalse(expense.copy(amount = "0", remaining = "17").valid())
        assertFalse(expense.copy(basis = basis.copy(pack = pack.copy(eligible = false))).valid())
    }

    @Test fun measurementNeedsDifferenceAndReason() {
        val measurement = ReserveInput(basis, "16", null, "Проверка")
        assertTrue(measurement.valid())
        assertFalse(measurement.copy(remaining = "17.00").valid())
        assertFalse(measurement.copy(reason = " ").valid())
    }
}
