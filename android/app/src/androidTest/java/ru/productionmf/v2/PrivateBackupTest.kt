package ru.productionmf.v2

import android.content.Context
import android.content.ContextWrapper
import androidx.room.withTransaction
import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.SupportSQLiteOpenHelper
import androidx.work.BackoffPolicy
import androidx.work.NetworkType
import net.zetetic.database.sqlcipher.SupportOpenHelperFactory
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID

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
        assertEquals(1, vault.otherQueueCounts(settings, employee).waiting)
        assertEquals(now, current.use { it.drafts().pending(1).single() }.copy(ordinal = 0))
        assertFalse(deliverClosedQueues(context, vault) { _, store ->
            val original = store.use { it.drafts().pending(1).single() }
            assertEquals(old.eventId, original.eventId)
            assertEquals(old.original, original.original)
            store.use { it.drafts().status(original.eventId, "received", "applied") }
        })
        assertEquals(QueueCounts(), vault.otherQueueCounts(settings, employee))
        assertEquals(QueueCounts(applied = 1), owner.use { it.drafts().counts() })
        val counts = owner.use { db ->
            val dao = db.drafts()
            for (state in listOf("received", "waiting_dependency", "rejected", "conflict")) {
                val event = id()
                dao.append(DraftOriginal(event, "{}"))
                dao.queue(DraftOutbox(event, if (state == "rejected") "queued" else "received", state))
            }
            dao.counts()
        }
        assertEquals(QueueCounts(applied = 1, waiting = 2, problems = 2), counts)
        vault.publishQueueCounts(settings, author, counts)
        vault.publishQueueCounts(settings, employee, QueueCounts(waiting = 3))
        assertEquals(QueueCounts(waiting = 2, problems = 2), Vault(context).otherQueueCounts(settings, employee))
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
        val schema = InstrumentationRegistry.getInstrumentation().context.assets
            .open("ru.productionmf.v2.ProfileDatabase/2.json").bufferedReader().use { JSONObject(it.readText()) }
            .getJSONObject("database")
        val scope = sourceChecksum("${settings.scope}:$author")
        val original = DraftOriginal(id(), """{"sealed":"from v2"}""")
        System.loadLibrary("sqlcipher")
        val passphrase = vault.roomPassphrase(scope)
        val callback = object : SupportSQLiteOpenHelper.Callback(2) {
            override fun onCreate(db: SupportSQLiteDatabase) {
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
                .name("profile-$scope.db").callback(callback).build()).use { it.writableDatabase }
        } finally {
            passphrase.fill(0)
        }
        owner.use { db ->
            assertEquals(original, db.drafts().pending(1).single().copy(ordinal = 0))
            assertEquals(DraftOutbox(original.eventId, "local", "pending"), db.drafts().outbox(original.eventId))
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
