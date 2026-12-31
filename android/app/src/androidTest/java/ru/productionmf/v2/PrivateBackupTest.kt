package ru.productionmf.v2

import android.content.Context
import android.content.ContextWrapper
import android.net.Uri
import androidx.room.withTransaction
import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.SupportSQLiteOpenHelper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.work.BackoffPolicy
import androidx.work.NetworkType
import java.io.File
import java.io.RandomAccessFile
import java.util.UUID
import kotlin.coroutines.AbstractCoroutineContextElement
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.ThreadContextElement
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import net.zetetic.database.sqlcipher.SupportOpenHelperFactory
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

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

@RunWith(AndroidJUnit4::class)
class PrivateBackupTest {
    private val testScope = UUID.randomUUID().toString()
    private val context = object : ContextWrapper(InstrumentationRegistry.getInstrumentation().targetContext) {
        override fun getSharedPreferences(name: String, mode: Int) =
            super.getSharedPreferences("$testScope-$name", mode)
    }
    private val settings = ServerSettings("https://mf-test.example", "test", id(), id(), id())
    private val vault = Vault(context)
    private val author = id()
    private val owner = ProfileStore(context, vault, settings, author)
    private val source = id()

    @Test fun restoreIsAtomicAndKeepsDifferentBytesUnderTheSameId() = runBlocking {
        val id = id()
        val draft = id()
        val backed = archive(id, draft, "Разрешённая копия")
        val invalid = JSONObject(backed.toString()).put("manifestSha256", "0".repeat(64))
        assertTrue(runCatching { owner.mergeBackup(id, invalid, settings.deviceId) }.isFailure)
        assertTrue(owner.use { it.drafts().pending(10) }.isEmpty())
        assertEquals(RestoreResult(added = 1), owner.mergeBackup(id, backed, settings.deviceId))
        assertEquals(RestoreResult(), owner.mergeBackup(id, backed, settings.deviceId))
        assertEquals(RestoreResult(conflicts = 1), owner.mergeBackup(id, archive(id, draft, "Вариант"), settings.deviceId))
        val reopened = ProfileStore(context, Vault(context), settings, author)
        assertEquals(backed.getJSONArray("originals").getString(0), reopened.use { it.drafts().pending(10).single().original })
        assertEquals(id, reopened.draftViews().single().outbox?.backupId)
        assertTrue(ProfileStore(context, vault, settings, this@PrivateBackupTest.id()).draftViews().isEmpty())
    }

    @Test fun workerSelectionRetainsOldQueueOnFailureAndDoesNotVisitCurrentQueue() = runBlocking {
        val employee = id()
        val current = ProfileStore(context, vault, settings, employee)
        val old = DraftOriginal(id(), """{"sealed":"old origin"}""")
        val now = DraftOriginal(id(), """{"sealed":"active origin"}""")
        suspend fun put(store: ProfileStore, original: DraftOriginal) = store.use { db ->
            db.withTransaction {
                db.drafts().append(original)
                db.drafts().queue(DraftOutbox(original.eventId, "local", "pending"))
            }
        }
        put(owner, old)
        put(current, now)
        vault.registerQueue(settings, author)
        vault.registerQueue(settings, employee)
        vault.saveSettings(settings)
        vault.saveSession("former-synthetic-session")
        vault.bindQueueOwner("former-synthetic-session", author)
        vault.queueLogout(settings, "former-synthetic-session")
        vault.saveSession("new-synthetic-session")
        vault.bindQueueOwner("new-synthetic-session", employee)

        val attempted = mutableListOf<String>()
        assertTrue(deliverClosedQueues(context, vault) { scope, store ->
            attempted += scope.author
            assertEquals(old.original, store.use { it.drafts().pending(1).single().original })
            throw WifiUnavailable()
        })
        assertEquals(listOf(author), attempted)
        assertEquals(1, vault.otherQueueCount(settings, employee))
        assertEquals(now, current.use { it.drafts().pending(1).single() }.copy(ordinal = 0))
        assertFalse(deliverClosedQueues(context, vault) { _, store ->
            val original = store.use { it.drafts().pending(1).single() }
            assertEquals(old.eventId, original.eventId)
            assertEquals(old.original, original.original)
            store.use { it.drafts().status(original.eventId, "received", "applied") }
        })
        assertEquals(0, vault.otherQueueCount(settings, employee))
    }

    @Test fun workManagerRequestsUseNetworkAndExponentialBackoff() {
        val immediate = QueueDeliveryWorker.immediateRequest().workSpec
        val periodic = QueueDeliveryWorker.periodicRequest().workSpec
        for (work in listOf(immediate, periodic)) {
            assertEquals(NetworkType.CONNECTED, work.constraints.requiredNetworkType)
            assertEquals(BackoffPolicy.EXPONENTIAL, work.backoffPolicy)
            assertEquals(30_000L, work.backoffDelayDuration)
        }
        assertEquals(15 * 60_000L, periodic.intervalDuration)
    }

    @Test fun migrationFromVersionTwoPreservesOriginalAndQueue() = runBlocking {
        val original = DraftOriginal(id(), """{"sealed":"from v2"}""")
        versionTwo(author, original)
        owner.use { db ->
            assertEquals(original, db.drafts().pending(1).single().copy(ordinal = 0))
            assertEquals(DraftOutbox(original.eventId, "local", "pending"), db.drafts().outbox(original.eventId))
        }
    }

    @Test fun cancelOldModelDuringCriticalWrite() = runBlocking {
        withTimeout(30_000) {
            val colleague = id()
            val device = isolatedDevice(colleague)
            for (employee in listOf(author, colleague)) vault.registerQueue(settings, employee)
            fun store(employee: String) = ProfileStore(context, Vault(context), settings, employee)
            store(colleague).use { assertTrue(it.drafts().outstanding().isEmpty()) }
            val previous = LocalProfile(author, """{"scopeRevision":1}""")
            val next = LocalProfile(author, """{"scopeRevision":2}""")
            val event = id()
            val original = JSONObject().put("eventId", event).put("authorId", author).put("scopeRevision", 1)
                .put("deviceId", settings.deviceId).put("deviceSignature", "synthetic").toString()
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
            val transactionEnded = CompletableDeferred<Boolean>()
            val model = launch(exit) {
                store(author).use { db ->
                    try {
                        db.withTransaction {
                            db.profiles().save(next)
                            db.drafts().cursor(LocalCursor("critical", "cancelled"))
                            db.drafts().status(event, "received", "applied")
                            // Room's transaction context completes after endTransaction().
                            currentCoroutineContext().job.invokeOnCompletion { transactionEnded.complete(db.isOpen) }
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
                    assertTrue(transactionEnded.isCompleted)
                    assertEquals(previous, db.profiles().get(author))
                    assertEquals("before", db.drafts().cursor("critical"))
                    assertEquals(pending, db.drafts().outbox(event))
                    assertTrue(original == db.drafts().pending(2).single().original)
                }
            }
            assertFalse(reader.isCompleted)
            model.cancel()
            model.join()
            assertTrue(model.isCancelled)
            assertTrue("Room closed before rollback", openAtRollback.await())
            reader.await()
            assertTrue("Closed before endTransaction", transactionEnded.await())
            assertEquals(UpdateDeferral.Queue, updatePreflight(device, settings, colleague, "warehouse", {}) {
                throw AssertionError("Read of another employee's receipt")
            })
            store(colleague).use { db ->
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
                assertTrue(original == db.drafts().awaitingBackup(2).single().original)
                assertEquals(pending, db.drafts().outbox(event))
            }
        }
    }

    private fun profileName(employee: String) = "profile-${sourceChecksum("${settings.scope}:$employee")}.db"

    private fun isolatedDevice(colleague: String): Context {
        val names = listOf(author, colleague).map(::profileName)
        return object : ContextWrapper(context) {
            override fun databaseList() = super.databaseList().filter { it in names }.toTypedArray()
            override fun getNoBackupFilesDir() = super.getNoBackupFilesDir().resolve(testScope).apply { mkdirs() }
        }
    }

    @Test fun updatePreflightReadsBothQueuesAndRetainedOriginalWithoutWriting() = runBlocking {
        val colleague = id()
        val active = ProfileStore(context, vault, settings, colleague)
        val device = isolatedDevice(colleague)
        val eventId = id()
        val envelope = JSONObject().put("eventId", eventId).put("authorId", author)
            .put("deviceId", settings.deviceId).put("deviceSignature", "synthetic/signature")
        val event = DraftOriginal(eventId, envelope.toString())
        for (employee in listOf(author, colleague)) vault.registerQueue(settings, employee)
        vault.publishQueueCount(settings, author, 0)
        owner.use { db ->
            db.drafts().append(event)
            db.drafts().queue(DraftOutbox(event.eventId, "queued", "pending"))
        }
        var viewer = colleague
        suspend fun inspect(get: suspend (String) -> JSONObject = { throw AssertionError(it) }) =
            updatePreflight(device, settings, viewer, "warehouse", {}, get)
        assertEquals(UpdateDeferral.Inventory, inspect())
        assertFalse(context.getDatabasePath(profileName(colleague)).exists())
        active.use { it.drafts().pendingCount() }
        assertEquals(UpdateDeferral.Queue, inspect())
        viewer = author
        assertEquals(UpdateDeferral.Wifi, inspect { throw WifiUnavailable() })
        val receipt = JSONObject().put("eventId", id()).put("revision", 1).put("deliveryStatus", "received")
            .put("processingStatus", "waiting_dependency").put("receivedAt", "2026-12-01T00:00:00Z")
        assertEquals(UpdateDeferral.Queue, inspect { receipt })
        val hash = sourceChecksum(canonicalOrderPlan(envelope))
        receipt.put("originalSha256", hash)
        assertEquals(UpdateDeferral.Queue, inspect { receipt })
        receipt.put("eventId", event.eventId).remove("originalSha256")
        assertEquals(UpdateDeferral.Queue, inspect { receipt })
        receipt.put("originalSha256", sourceChecksum(canonicalOrderPlan(envelope.put("deviceSignature", "changed"))))
        assertEquals(UpdateDeferral.Queue, inspect { receipt })
        receipt.put("originalSha256", hash)
        assertEquals(UpdateDeferral.Receipt, inspect { path ->
            assertEquals("/sync/events/${event.eventId}?original=sha256", path)
            receipt
        })
        owner.use { db ->
            assertEquals(event.original, db.drafts().original(event.eventId)?.original)
            assertEquals("queued", db.drafts().outbox(event.eventId)?.delivery)
            db.drafts().status(event.eventId, "received", "waiting_dependency")
        }
        viewer = colleague
        assertEquals(UpdateDeferral.Receipt, inspect())
        owner.use { db ->
            val dao = db.drafts()
            assertEquals("waiting_dependency", dao.outbox(eventId)?.processing)
            assertEquals(event.original, dao.outstanding().single().original)
            assertEquals(event.original, dao.awaitingBackup(2).single().original)
        }

        val caseId = id()
        val uploads = OriginalUploads(device, settings, author, "supplier", caseId)
        val picked = File(context.cacheDir, "$caseId.txt").apply { writeText("supplier") }
        val fileId = uploads.stage(Uri.fromFile(picked), emptyList())
        check(picked.delete())
        val encrypted = device.noBackupFilesDir.listFiles()!!.single()
        val bytes = encrypted.readBytes()
        assertEquals(UpdateDeferral.Files, inspect())
        viewer = author
        val manifest = checkNotNull(uploads.pending(emptyList())[fileId])
        val file = manifest.json().put("fileId", fileId.toString()).put("source", "supplier")
            .put("authorId", author).put("verifiedAt", "2026-12-01T00:00:00Z")
        val response = JSONObject().put("files", JSONArray().put(file))
        file.put("sha256", "0".repeat(64))
        assertEquals(UpdateDeferral.Files, inspect { response })
        file.put("sha256", manifest.sha256)
        assertEquals(UpdateDeferral.Receipt, inspect { response })
        val fileOwner = uploadOwner(settings, author, "supplier")
        assertTrue(vault.awaitingUpload(fileOwner, fileId))
        vault.finishUpload(fileOwner, fileId)
        viewer = colleague
        assertEquals(UpdateDeferral.Files, inspect())
        viewer = author
        for (other in listOf(settings.copy(deviceId = id()), settings.copy(organizationId = id()))) {
            val failure = runCatching {
                OriginalUploads.verifyLocalFiles(device, other, author, "warehouse") { throw AssertionError(it) }
            }.exceptionOrNull()
            assertTrue(failure is IllegalStateException)
        }
        assertEquals(UpdateDeferral.Files, inspect { JSONObject().put("files", JSONArray()) })
        file.put("authorId", colleague)
        assertEquals(UpdateDeferral.Files, inspect { response })
        file.put("authorId", author)
        assertEquals(UpdateDeferral.Receipt, inspect { path ->
            assertEquals("/incoming-quality/cases/$caseId/files", path)
            response
        })
        assertFalse(vault.awaitingUpload(fileOwner, fileId))
        assertArrayEquals(bytes, encrypted.readBytes())
        encrypted.writeBytes(bytes.copyOf(bytes.size - 1))
        assertEquals(UpdateDeferral.Files, inspect())

        // Synthetic frames under the original AAD, including a #188 manifest without a binding.
        val scope = sourceChecksum("$fileOwner:$caseId")
        fun fixture(header: String) {
            RandomAccessFile(encrypted, "rw").use { output ->
                output.setLength(0)
                for ((label, value) in listOf("manifest" to header, "0" to "supplier")) {
                    val frame = vault.sealUpload("$scope/$fileId/$label", value.toByteArray())
                    output.writeInt(frame.size)
                    output.write(frame)
                }
            }
        }
        fixture("${manifest.json()}\n${id()}")
        assertEquals(UpdateDeferral.Files, inspect())
        fixture(manifest.json().toString())
        val legacy = encrypted.readBytes()
        assertEquals(UpdateDeferral.Files, inspect())
        vault.rememberUpload(fileOwner, fileId, caseId)
        assertEquals(UpdateDeferral.Receipt, inspect { response })
        assertArrayEquals(legacy, encrypted.readBytes())
        owner.use { db ->
            assertEquals(event.original, db.drafts().original(event.eventId)?.original)
            assertEquals("waiting_dependency", db.drafts().outbox(event.eventId)?.processing)
        }
    }

    @Test fun failedMigrationKeepsBothEmployeesQueuesAndPendingSupplierFile() = runBlocking {
        val colleague = id()
        val events = listOf(author, colleague).associateWith { employee ->
            val eventId = id()
            val raw = JSONObject().put("eventId", eventId).put("authorId", employee)
                .put("deviceId", settings.deviceId).put("type", "draft_saved").toString()
            val event = DraftOriginal(eventId, raw)
            vault.registerQueue(settings, employee)
            versionTwo(employee, event) { db ->
                db.execSQL("INSERT INTO local_drafts VALUES (?, ?, 1, ?, ?)",
                    arrayOf(employee, eventId, "2026-11-24T00:00:00Z", DraftSpec(employee, "").json().toString()))
                // Force the last migration statement to fail after all three ALTERs.
                if (employee == author) db.execSQL("CREATE INDEX restore_variants ON draft_outbox(delivery)")
            }
            event
        }
        val caseId = id()
        val fileOwner = uploadOwner(settings, author, "supplier")
        fun uploads() = OriginalUploads(context, settings, author, "supplier", caseId)
        val source = "supplier-$caseId".repeat(6000)
        val picked = File(context.cacheDir, "$caseId.txt").apply { writeText(source) }
        val fileId = uploads().stage(Uri.fromFile(picked), emptyList())
        check(picked.delete())
        val encrypted = context.noBackupFilesDir.resolve("${sourceChecksum("$fileOwner:$caseId")}-$fileId.upload")
        val bytes = encrypted.readBytes()

        suspend fun verify(employee: String) {
            val event = events.getValue(employee)
            ProfileStore(context, Vault(context), settings, employee).use { db ->
                val dao = db.drafts()
                assertEquals(event, dao.pending(2).single().copy(ordinal = 0))
                assertEquals(DraftOutbox(event.eventId, "local", "pending"), dao.outbox(event.eventId))
                assertEquals(LocalDraft(employee, event.eventId, 1, "2026-11-24T00:00:00Z",
                    DraftSpec(employee, "").json().toString()), dao.local().single())
            }
        }
        suspend fun verifyFile() {
            assertTrue(Vault(context).awaitingUpload(fileOwner, fileId))
            assertEquals(sourceChecksum(source), uploads().pending(emptyList())[fileId]?.sha256)
            assertArrayEquals(bytes, encrypted.readBytes())
        }

        verify(colleague)
        val failure = runCatching { owner.use { it.drafts().pendingCount() } }.exceptionOrNull()
        assertTrue("Unexpected migration outcome: $failure",
            generateSequence(failure) { it.cause }.any { it.message?.contains("restore_variants") == true })
        verifyFile()
        verify(colleague)
        versionTwo(author) { db ->
            assertEquals(2, db.version)
            db.query("SELECT * FROM draft_outbox").use { rows ->
                assertEquals(listOf("eventId", "delivery", "processing"), rows.columnNames.toList())
                assertTrue(rows.moveToFirst())
                assertEquals(events.getValue(author).eventId, rows.getString(0))
                assertEquals("local", rows.getString(1))
                assertEquals("pending", rows.getString(2))
                assertFalse(rows.moveToNext())
            }
            db.execSQL("DROP INDEX restore_variants")
        }
        assertEquals(events.keys, Vault(context).queueScopes().map { it.author }.toSet())
        events.keys.forEach { verify(it) }
        verifyFile()
    }

    private fun versionTwo(employee: String, original: DraftOriginal? = null, inspect: (SupportSQLiteDatabase) -> Unit = {}) {
        val schema = InstrumentationRegistry.getInstrumentation().context.assets
            .open("ru.productionmf.v2.ProfileDatabase/2.json").bufferedReader().use { JSONObject(it.readText()) }
            .getJSONObject("database")
        val scope = sourceChecksum("${settings.scope}:$employee")
        System.loadLibrary("sqlcipher")
        val passphrase = vault.roomPassphrase(scope)
        val callback = object : SupportSQLiteOpenHelper.Callback(2) {
            override fun onCreate(db: SupportSQLiteDatabase) {
                checkNotNull(original) { "Missing v2 profile after migration failure" }
                for (entity in schema.getJSONArray("entities").objects()) {
                    db.execSQL(entity.getString("createSql").replace("\${TABLE_NAME}", entity.getString("tableName")))
                    val indices = entity.optJSONArray("indices")?.objects().orEmpty()
                    for (index in indices) {
                        db.execSQL(index.getString("createSql").replace("\${TABLE_NAME}", entity.getString("tableName")))
                    }
                }
                val setup = schema.getJSONArray("setupQueries")
                for (i in 0 until setup.length()) db.execSQL(setup.getString(i))
                db.execSQL("INSERT INTO draft_originals (eventId,original) VALUES (?,?)", arrayOf(original.eventId, original.original))
                db.execSQL("INSERT INTO draft_outbox (eventId,delivery,processing) VALUES (?,'local','pending')", arrayOf(original.eventId))
            }
            override fun onUpgrade(db: SupportSQLiteDatabase, oldVersion: Int, newVersion: Int) = error("Unexpected upgrade")
        }
        try {
            SupportOpenHelperFactory(passphrase).create(SupportSQLiteOpenHelper.Configuration.builder(context)
                .name("profile-$scope.db").callback(callback).build()).use { inspect(it.writableDatabase) }
        } finally {
            passphrase.fill(0)
        }
    }

    private fun archive(id: String, draft: String, title: String): JSONObject {
        val event = JSONObject().put("envelopeVersion", 1).put("eventId", id).put("type", "draft_saved")
            .put("deviceId", source).put("authorId", author).put("occurredAt", "2026-11-24T00:00:00Z")
            .put("deviceSignature", "synthetic").put("offlineProof", JSONObject().put("signedPermit", "synthetic"))
            .put("dependencies", JSONArray()).put("files", JSONArray())
            .put("payload", JSONObject().put("draftId", draft).put("baseRevision", 0).put("spec", DraftSpec(title, "").json()))
        val raw = event.toString()
        return JSONObject().put("formatVersion", 1).put("sourceDeviceId", source)
            .put("originals", JSONArray(listOf(raw))).put("files", JSONArray())
            .put("deliveryTicket", "synthetic_backup_delivery_ticket")
            .put("queue", JSONArray(listOf(JSONObject().put("eventId", id).put("state", "pending"))))
            .put("manifestSha256", backupChecksum(source, listOf(raw), listOf(id to "pending")))
    }

    private fun id() = UUID.randomUUID().toString()
}
