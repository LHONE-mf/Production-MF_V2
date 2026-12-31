package ru.productionmf.v2

import androidx.room.withTransaction
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.ThreadContextElement
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.UUID
import kotlin.coroutines.AbstractCoroutineContextElement
import kotlin.coroutines.CoroutineContext

// Signal after the cancelled caller leaves its IO dispatch, while Room still owns the
// transaction thread. Signalling directly from finally would race ProfileStore.close.
private class CallerExit : ThreadContextElement<Unit>, AbstractCoroutineContextElement(Key) {
    companion object Key : CoroutineContext.Key<CallerExit>
    private val leaving = ThreadLocal<Boolean>()
    val exited = CompletableDeferred<Unit>()
    fun mark() = leaving.set(true)
    override fun updateThreadContext(context: CoroutineContext) = Unit
    override fun restoreThreadContext(context: CoroutineContext, oldState: Unit) {
        if (leaving.get() == true) {
            leaving.remove()
            exited.complete(Unit)
        }
    }
}

class ProfileCancellationTest {
    @Test fun cancelOldModelDuringCriticalWrite() = runBlocking {
        withTimeout(30_000) {
            fun id() = UUID.randomUUID().toString()
            val context = InstrumentationRegistry.getInstrumentation().targetContext
            val settings = ServerSettings("https://mf-test.example", "test", id(), id(), id())
            val author = id()
            fun store(employee: String) = ProfileStore(context, Vault(context), settings, employee)
            val previous = LocalProfile(author, """{"scopeRevision":1}""")
            val next = LocalProfile(author, """{"scopeRevision":2}""")
            val event = id()
            val original = """{"eventId":"$event","authorId":"$author","scopeRevision":1}"""
            val pending = DraftOutbox(event, "queued", "pending")
            store(author).use { db ->
                db.withTransaction {
                    db.profiles().save(previous)
                    db.drafts().cursor(LocalCursor("critical", "before"))
                    db.drafts().append(DraftOriginal(event, original))
                    db.drafts().queue(pending)
                }
            }

            val exit = CallerExit()
            val writing = CompletableDeferred<ProfileDatabase>()
            val openAtRollback = CompletableDeferred<Boolean>()
            val model = launch(exit) {
                store(author).use { db ->
                    try {
                        db.withTransaction {
                            db.profiles().save(next)
                            db.drafts().cursor(LocalCursor("critical", "cancelled"))
                            db.drafts().status(event, "received", "applied")
                            writing.complete(db)
                            try {
                                awaitCancellation()
                            } finally {
                                withContext(NonCancellable) {
                                    withTimeout(10_000) { exit.exited.await() }
                                    openAtRollback.complete(db.isOpen)
                                }
                            }
                        }
                    } finally {
                        exit.mark()
                    }
                }
            }
            val old = writing.await()
            val reader = async(start = CoroutineStart.UNDISPATCHED) {
                store(author).use { db ->
                    assertFalse(old.isOpen)
                    assertTrue(openAtRollback.isCompleted)
                    assertEquals(previous, db.profiles().get(author))
                    assertEquals("before", db.drafts().cursor("critical"))
                    assertEquals(pending, db.drafts().outbox(event))
                    assertEquals(original, db.drafts().pending(2).single().original)
                }
            }
            assertFalse(reader.isCompleted)
            model.cancel()
            model.join()
            assertTrue(model.isCancelled)
            assertTrue("Room closed before rollback", openAtRollback.await())
            reader.await()
            store(id()).use { db ->
                assertEquals(null, db.profiles().get(author))
                assertTrue(db.drafts().outstanding().isEmpty())
            }
            store(author).use { db ->
                db.withTransaction {
                    db.profiles().save(next)
                    db.drafts().cursor(LocalCursor("critical", "retry"))
                }
            }
            store(author).use { db ->
                assertEquals(next, db.profiles().get(author))
                assertEquals("retry", db.drafts().cursor("critical"))
                assertEquals(original, db.drafts().awaitingBackup(2).single().original)
                assertEquals(pending, db.drafts().outbox(event))
            }
        }
    }
}
