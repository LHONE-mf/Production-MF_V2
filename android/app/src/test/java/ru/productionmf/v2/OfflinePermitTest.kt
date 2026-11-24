package ru.productionmf.v2

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class OfflinePermitTest {
    private val anchor = PermitClock("42", 1_000, 1_700_000_000_000)

    @Test fun deepSleepAndProcessRestartUseOriginalAnchor() {
        val twelveHours = 43_200_000L
        val afterSleep = anchor.copy(elapsed = anchor.elapsed + twelveHours, wall = anchor.wall + twelveHours)
        assertEquals(twelveHours, permitElapsed(anchor.copy(), afterSleep, permitDay))
        assertEquals(permitDay - 1, permitElapsed(anchor, after(permitDay - 1), permitDay))
        assertNull(permitElapsed(anchor, after(permitDay), permitDay))
    }

    @Test fun changingWallClockCannotExtendPermit() {
        val reading = after(10_000)
        assertNull(permitElapsed(anchor, reading.copy(wall = reading.wall - 3_600_000), permitDay))
        assertNull(permitElapsed(anchor, reading.copy(wall = reading.wall + 3_600_000), permitDay))
        assertNull(permitElapsed(anchor, after(permitDay).copy(wall = anchor.wall), permitDay))
    }

    @Test fun rebootMissingBootMarkerAndReversedMonotonicTimeFailClosed() {
        assertNull(permitElapsed(anchor, after(20_000).copy(boot = "43"), permitDay))
        assertNull(permitElapsed(anchor.copy(boot = ""), after(20_000).copy(boot = ""), permitDay))
        assertNull(permitElapsed(anchor, after(-1), permitDay))
    }

    private fun after(duration: Long) = anchor.copy(elapsed = anchor.elapsed + duration, wall = anchor.wall + duration)
}
