package ru.productionmf.v2

import org.junit.Assert.assertEquals
import org.junit.Test

class NetworkRoutesTest {
    @Test fun wifiChangesAreTrackedPerNetwork() {
        val routes = NetworkRoutes()
        routes.wifiReady(1)
        routes.wifiReady(2)
        routes.wifiReady(1)
        assertEquals(2L, routes.changes.value)
        routes.wifiLost(1)
        routes.wifiLost(1)
        routes.wifiReady(2)
        assertEquals(3L, routes.changes.value)
        routes.wifiReady(1)
        assertEquals(4L, routes.changes.value)
    }

    @Test fun repeatedDenialDoesNotHideARealDefaultRouteChange() {
        val routes = NetworkRoutes()
        routes.defaultChanged(1, wifi = true, vpn = false)
        routes.defaultChanged(1, wifi = false, vpn = false)
        routes.defaultChanged(1, wifi = false, vpn = true)
        routes.defaultChanged(1, wifi = false, vpn = true)
        assertEquals(3L, routes.changes.value)
        routes.defaultChanged(2, wifi = false, vpn = true)
        routes.defaultLost()
        routes.defaultLost()
        assertEquals(5L, routes.changes.value)
    }
}
