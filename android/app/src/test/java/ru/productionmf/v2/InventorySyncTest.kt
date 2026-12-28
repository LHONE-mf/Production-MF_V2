package ru.productionmf.v2

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test

class InventorySyncTest {
    @Test fun delayedEligibleReadCannotOverwriteNewRestriction() = runBlocking {
        var server = "eligible"
        var cached = "unknown"
        val release = CompletableDeferred<Unit>()
        val foreground = async(start = CoroutineStart.UNDISPATCHED) {
            withInventorySync {
                val response = server
                release.await()
                cached = response
            }
        }
        server = "restricted"
        val worker = async(start = CoroutineStart.UNDISPATCHED) {
            withInventorySync { cached = server }
        }
        assertEquals("unknown", cached)
        release.complete(Unit)
        foreground.await()
        worker.await()
        assertEquals("restricted", cached)
    }
}
