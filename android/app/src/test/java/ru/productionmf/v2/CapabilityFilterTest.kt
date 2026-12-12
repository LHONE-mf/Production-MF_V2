package ru.productionmf.v2

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CapabilityFilterTest {
    @Test fun duplicateNotificationsDoNotInterruptTheRetry() {
        val filter = CapabilityFilter()
        assertTrue(filter.changed(1, allowedWifi = true, vpn = false))
        assertTrue(filter.changed(2, allowedWifi = true, vpn = false))
        assertFalse(filter.changed(1, allowedWifi = true, vpn = false))
        filter.lost(1)
        assertFalse(filter.changed(2, allowedWifi = true, vpn = false))
        assertTrue(filter.changed(1, allowedWifi = true, vpn = false))
    }

    @Test fun changedEligibilityVpnAndDefaultReplacementInvalidateTheView() {
        val filter = CapabilityFilter()
        assertTrue(filter.changed(1, true, false))
        assertTrue(filter.changed(1, false, false))
        assertTrue(filter.changed(1, false, true))
        assertFalse(filter.changed(1, false, true))
        assertTrue(filter.changed(1, true, false))
        filter.reset()
        assertTrue(filter.changed(1, true, false))
    }
}
