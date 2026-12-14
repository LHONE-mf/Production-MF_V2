package ru.productionmf.v2

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class RemainingConfirmationTest {
    private val basis = RemainingBasis("mix", "version", "start", "pack", "event", "2.00", "kg")

    @Test fun coverageUsesOnlyTheServerListForThesePackages() {
        val sources = listOf(basis, basis.copy(pack = "other", event = "second"))
        assertEquals(listOf("other"), missingPackages(sources, listOf("other")))
        assertEquals(emptyList<String>(), missingPackages(sources, emptyList<String>()))
        for (invalid in listOf(null, listOf("unknown"), listOf("pack", "pack"), listOf(1))) {
            assertEquals(null, missingPackages(sources, invalid))
        }
        assertEquals(null, missingPackages(emptyList(), emptyList<String>()))
    }

    @Test fun exactComparisonIncludingZero() {
        assertFalse(basis.differs("2.000"))
        assertTrue(basis.differs("2.000000000000000001"))
        assertTrue(basis.differs("0"))
        assertFalse(basis.copy(observed = "0.00").differs("0"))
    }

    @Test fun invalidOrDifferentWithoutRemeasurementCannotBeSubmitted() {
        for (value in listOf("", "-1", "2e0", "00", "2.", "1".repeat(37), "0", "1.999999999999999999")) {
            assertThrows(IllegalArgumentException::class.java) { basis.body(listOf(basis), value, false) }
        }
    }

    @Test fun staleOrAmbiguousBasisRequiresReopeningEvenAfterRemeasurement() {
        for (fresh in listOf(
            emptyList(), listOf(basis, basis.copy(event = "new")),
            listOf(basis.copy(operation = "other")), listOf(basis.copy(version = "other")),
            listOf(basis.copy(start = "other")), listOf(basis.copy(pack = "other")),
            listOf(basis.copy(event = "new")), listOf(basis.copy(unit = "g")),
            listOf(basis.copy(observed = "2.000000000000000001")),
        )) {
            val failure = assertThrows(ApiRejected::class.java) { basis.body(fresh, "0", true) }
            assertEquals(409, failure.status)
        }
    }
}
