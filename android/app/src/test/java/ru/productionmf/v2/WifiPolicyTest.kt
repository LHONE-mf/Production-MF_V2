package ru.productionmf.v2

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class WifiPolicyTest {
    @Test fun acceptsOnlyPhysicalWifi() {
        assertTrue(wifiAllowed(wifi = true, cellular = false, vpn = false, notVpn = true))
        assertFalse(wifiAllowed(wifi = false, cellular = true, vpn = false, notVpn = true))
        assertFalse(wifiAllowed(wifi = true, cellular = true, vpn = false, notVpn = true))
        assertFalse(wifiAllowed(wifi = true, cellular = false, vpn = true, notVpn = false))
        assertFalse(wifiAllowed(wifi = true, cellular = false, vpn = false, notVpn = false))
    }

    @Test fun repeatedCapabilitiesKeepTheFormButRouteChangesInvalidateIt() {
        val routes = NetworkRoutes()
        val revision = routes.changes
        routes.wifiReady(1)
        routes.defaultChanged(1, wifi = true, vpn = false)
        val connected = revision.value
        routes.wifiReady(1)
        routes.defaultChanged(1, wifi = true, vpn = false)
        assertEquals(connected, revision.value)
        routes.defaultChanged(1, wifi = false, vpn = true)
        assertEquals(connected + 1, revision.value)
        routes.defaultChanged(1, wifi = true, vpn = false)
        routes.defaultChanged(2, wifi = true, vpn = false)
        routes.defaultLost()
        routes.wifiLost(1)
        routes.wifiReady(1)
        assertEquals(connected + 6, revision.value)
    }

    @Test fun syncFailureRetainsTypeWithoutServerText() {
        val failure = ApiRejected(429, "rate_limited", "private response")
        val status = syncFailureStatus(failure)
        assertTrue(status.contains("type=ApiRejected cause=null http=429 code=rate_limited"))
        assertFalse(status.contains("private"))
        val unknown = syncFailureStatus(ApiRejected(503, "private code", "private message"))
        assertTrue(unknown.contains("http=503 code=other"))
        assertFalse(unknown.contains("private"))
        assertTrue(syncFailureStatus(WifiUnavailable()).startsWith("type=WifiUnavailable "))
        val tls = javax.net.ssl.SSLHandshakeException("private host")
        tls.initCause(java.security.cert.CertificateException("private certificate"))
        val handshake = syncFailureStatus(tls)
        assertTrue(handshake.startsWith("type=SSLHandshakeException cause=CertificateException "))
        assertFalse(handshake.contains("private"))
    }

    @Test fun requiresHttpsOrigin() {
        assertEquals("https://mf-test.example:3443", serverOrigin("https://mf-test.example:3443/"))
        for (origin in listOf("http://mf-test.example", "https://mf-test.example/path",
            "https://user@mf-test.example", "https://mf-test.example/?token=x", "https://mf-test.example/#x")) {
            assertThrows(IllegalArgumentException::class.java) { serverOrigin(origin) }
        }
    }
}
