package ru.productionmf.v2

import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.SupportSQLiteOpenHelper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import net.zetetic.database.sqlcipher.SupportOpenHelperFactory
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class DraftStorageTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val settings = ServerSettings("https://mf-test.example", "test", id(), id(), id())
    private val author = id()
    private val store = ProfileStore(context, Vault(context), settings, author)

    @Test fun reopenKeepsOriginalDraftAndOutboxAndHidesThemFromAnotherEmployee() = runBlocking {
        val anchor = PermitClock("42", 1_000, 1_700_000_000_000)
        val permit = OfflinePermit.bind(settings, JSONObject()
            .put("issuedAt", Instant.ofEpochMilli(anchor.wall).toString())
            .put("expiresAt", Instant.ofEpochMilli(anchor.wall + permitDay).toString())
            .put("permitId", id()).put("signedPermit", "synthetic")
            .put("authorId", author).put("deviceId", settings.deviceId).put("bootMarker", anchor.boot)
            .put("organizationId", settings.organizationId).put("environment", settings.environment)
            .put("instanceId", settings.instanceId).put("approvalEpoch", 1).put("scopeRevision", 0)
            .put("scopes", JSONArray(listOf("profile.read", "drafts.write"))), anchor)
        val id = id()
        val edit = DraftEdit(id, 0, null, DraftSpec("Черновик", "Сохранён без Wi-Fi"))
        val expiry = anchor.copy(elapsed = anchor.elapsed + permitDay, wall = anchor.wall + permitDay)
        val last = expiry.copy(elapsed = expiry.elapsed - 1, wall = expiry.wall - 1)
        store.saveDraft(edit, permit) { last }
        // ProfileStore closes SQLCipher after each operation. A new Vault and Room instance reopen the same file.
        val before = store.use { it.drafts().pending(10).single() }
        val reopened = ProfileStore(context, Vault(context), settings, author)
        val event = JSONObject(before.original)
        assertEquals(author, event.getString("authorId"))
        assertEquals(permitDay - 1, event.getJSONObject("offlineProof").getLong("elapsedMillis"))
        assertEquals(permit.issuedAt + permitDay - 1, Instant.parse(event.getString("occurredAt")).toEpochMilli())
        val restored = OfflinePermit.restore(settings, JSONObject(permit.stored().toString()))
        suspend fun denied(profile: ProfileStore, access: OfflinePermit, now: PermitClock) {
            val failure = runCatching { profile.saveDraft(edit.copy(id = id()), access) { now } }.exceptionOrNull()
            assertTrue(failure is IllegalArgumentException)
        }
        denied(reopened, restored, expiry)
        denied(reopened, restored, last.copy(boot = "43"))
        denied(reopened, restored, last.copy(wall = last.wall - 120_001))
        val readOnly = JSONObject(permit.stored().toString())
        readOnly.getJSONObject("claims").put("scopes", JSONArray(listOf("profile.read")))
        denied(reopened, OfflinePermit.restore(settings, readOnly), last)
        assertEquals(before, reopened.use { it.drafts().pending(10).single() })
        assertEquals(id, reopened.draftViews().single().version.id)
        assertEquals("Сохранено локально", reopened.draftViews().single().status)
        val replacement = ProfileStore(context, Vault(context), settings, id())
        denied(replacement, restored, last)
        assertTrue(replacement.draftViews().isEmpty())
        assertTrue(replacement.use { it.drafts().pending(10) }.isEmpty())
    }

    @Test fun oversizedDraftKeepsItsOriginalWithoutClaimingAServerResponse() = runBlocking {
        val event = id()
        val draft = id()
        val spec = DraftSpec("Черновик", "Сохранён локально").json()
        val original = JSONObject().put("eventId", event).put("type", "draft_saved")
            .put("deviceSignature", "synthetic").put("dependencies", JSONArray())
            .put("payload", JSONObject().put("draftId", draft).put("baseRevision", 0).put("spec", spec))
            .toString().padEnd(48 * 1024 + 1)
        store.use { db ->
            val dao = db.drafts()
            dao.append(DraftOriginal(event, original))
            dao.queue(DraftOutbox(event, "queued", "pending"))
            dao.saveLocal(LocalDraft(draft, event, 1, Instant.EPOCH.toString(), spec.toString()))
            assertTrue(dao.deliveryBatch().isEmpty())
        }
        val reopened = ProfileStore(context, Vault(context), settings, author)
        val view = reopened.draftViews().single()
        assertTrue(view.blocked)
        assertEquals("Размер подписанного события превышает 48 КиБ. Оригинал сохранён. Требуется разбор.", view.status)
        assertEquals("queued", view.outbox?.delivery)
        assertEquals(null, view.server)
        assertEquals(original, reopened.use { it.drafts().original(event)?.original })
    }

    @Test fun encryptedVersionOneProfileSurvivesMigration() = runBlocking {
        val vault = Vault(context)
        val scope = MessageDigest.getInstance("SHA-256").digest("${settings.scope}:$author".toByteArray())
            .joinToString("") { "%02x".format(it) }
        System.loadLibrary("sqlcipher")
        val passphrase = vault.roomPassphrase(scope)
        val factory = SupportOpenHelperFactory(passphrase)
        val callback = object : SupportSQLiteOpenHelper.Callback(1) {
            override fun onCreate(db: SupportSQLiteDatabase) {
                db.execSQL("CREATE TABLE profile (employeeId TEXT NOT NULL PRIMARY KEY, confirmedJson TEXT NOT NULL)")
                db.execSQL("CREATE TABLE room_master_table (id INTEGER PRIMARY KEY, identity_hash TEXT)")
                db.execSQL("INSERT INTO room_master_table VALUES (42, 'e2c1c0f26d857d0800f7b836b27a00e2')")
                db.execSQL("INSERT INTO profile VALUES (?, '{}')", arrayOf(author))
            }

            override fun onUpgrade(db: SupportSQLiteDatabase, oldVersion: Int, newVersion: Int) = error("Unexpected upgrade")
        }
        try {
            factory.create(SupportSQLiteOpenHelper.Configuration.builder(context)
                .name("profile-$scope.db").callback(callback).build()).use { it.writableDatabase }
        } finally {
            passphrase.fill(0)
        }
        assertEquals(LocalProfile(author, "{}"), store.use { it.profiles().get(author) })
        assertTrue(store.use { it.drafts().pending(10) }.isEmpty())
    }

    @Test fun failingPartOfPullKeepsPreviousCursorAndProjection() = runBlocking {
        val existing = id()
        val rejected = id()
        store.commitRegular("previous", listOf(row(existing, 1)))
        store.use { db ->
            db.openHelper.writableDatabase.execSQL("""CREATE TRIGGER reject_test_insert BEFORE INSERT ON confirmed_drafts
                WHEN NEW.id = '$rejected' BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END""")
        }
        val update = runCatching { store.commitRegular("new", listOf(row(existing, 2), row(rejected, 1))) }
        assertFalse(update.isSuccess)
        store.use { db ->
            assertEquals("previous", db.drafts().cursor("regular"))
            assertEquals(listOf(row(existing, 1)), db.drafts().confirmed())
        }
    }

    @Test fun receiptEnvelopeLimitCountsSignedUtf8AndPreservesRejectedOriginals() = runBlocking {
        val exact = "я".repeat(24 * 1024)
        assertTrue(exact.fitsSyncEnvelope())
        assertFalse((exact + "a").fitsSyncEnvelope())
        val anchor = PermitClock("42", 1_000, 1_700_000_000_000)
        val permit = OfflinePermit.bind(settings, JSONObject()
            .put("issuedAt", Instant.ofEpochMilli(anchor.wall).toString())
            .put("expiresAt", Instant.ofEpochMilli(anchor.wall + permitDay).toString())
            .put("permitId", id()).put("signedPermit", "synthetic")
            .put("authorId", author).put("deviceId", settings.deviceId).put("bootMarker", anchor.boot)
            .put("organizationId", settings.organizationId).put("environment", settings.environment)
            .put("instanceId", settings.instanceId).put("approvalEpoch", 1).put("scopeRevision", 0)
            .put("scopes", JSONArray(listOf("inventory.inbound", "inventory.inbound.v2"))), anchor)
        val receipt = InboundReceipt(id(), id(), id(), "Лот", null, null, "Поставщик", id(), "1", false,
            Instant.ofEpochMilli(anchor.wall).toString(), null, null, listOf(InboundPackage(id(), "A", "Пакет", "1")))
        val large = receipt.copy(supplierCharacteristics = List(40) {
            SupplierCharacteristic("Параметр $it", null, "界".repeat(400))
        })
        large.validate()
        val failure = runCatching { store.saveInbound(id(), large, permit) { anchor } }.exceptionOrNull()
        assertTrue(failure?.message.orEmpty().contains("48 КиБ"))
        assertTrue(store.use { it.drafts().outstanding() }.isEmpty())
        val old = DraftOriginal(id(), JSONObject().put("deviceSignature", "synthetic").put("payload", large.json(2)).toString())
        val child = DraftOriginal(id(), JSONObject().put("dependencies", JSONArray(listOf(old.eventId))).toString())
        store.use { db ->
            for (row in listOf(old, child)) {
                db.drafts().append(row)
                db.drafts().queue(DraftOutbox(row.eventId, "queued", "pending"))
            }
        }
        store.saveInbound(id(), receipt, permit) { anchor }
        store.use { db ->
            val dao = db.drafts()
            val ready = dao.deliveryBatch().map { it.first }
            assertEquals("Лот", JSONObject(ready.single().original).getJSONObject("payload").getString("lotNumber"))
        }
        ProfileStore(context, Vault(context), settings, author).use { db ->
            val dao = db.drafts()
            assertEquals(old.original, dao.original(old.eventId)?.original)
            assertEquals("envelope_too_large", dao.outbox(old.eventId)?.reasonCode)
            assertEquals("queued", dao.outbox(old.eventId)?.delivery)
            assertEquals("dependency_failed", dao.outbox(child.eventId)?.reasonCode)
            assertEquals(1, dao.pendingCount())
        }
    }

    @Test fun reserveRetriesRotateAndRespectTheActiveRole() = runBlocking {
        val expense = "material_consumed"
        val measure = "reserve_reconciled"
        val last = store.use { db ->
            val dao = db.drafts()
            suspend fun add(type: String, reason: String? = null): String {
                val event = id()
                val raw = JSONObject().put("type", type).put("dependencies", JSONArray()).toString()
                dao.append(DraftOriginal(event, raw))
                dao.queue(DraftOutbox(event, "queued", "pending", reasonCode = reason))
                return event
            }
            repeat(25) { add(expense, "version_stale") }
            val tail = add(expense, "version_stale")
            val supervisor = add(measure)
            val inbound = add("inventory_inbound")
            assertEquals(listOf(inbound), dao.deliveryBatch().map { it.first.eventId })
            assertEquals(listOf(supervisor, inbound), dao.deliveryBatch(measure).map { it.first.eventId })
            assertEquals(1, dao.backgroundPending())
            assertEquals(listOf(inbound), dao.awaitingBackup(25).map { it.eventId })
            val fresh = add(expense)
            val batch = dao.deliveryBatch(expense)
            assertEquals(25, batch.size)
            assertEquals(listOf(inbound, fresh), batch.take(2).map { it.first.eventId })
            assertFalse(batch.any { it.first.eventId == tail })
            tail
        }
        store.use { db ->
            assertTrue(db.drafts().deliveryBatch(expense).any { it.first.eventId == last })
            assertEquals(29, db.drafts().pendingCount())
        }
    }

    @Test fun aFullPageOfBlockedEditsDoesNotHideIndependentWork() = runBlocking {
        store.use { db ->
            val dao = db.drafts()
            suspend fun add(parent: String?, state: String): String {
                val event = id()
                val raw = JSONObject().put("dependencies", JSONArray(listOfNotNull(parent))).toString()
                dao.append(DraftOriginal(event, raw))
                dao.queue(DraftOutbox(event, if (state == "pending") "queued" else "received", state))
                return event
            }
            val waiting = add(null, "waiting_dependency")
            var parent = waiting
            repeat(25) { parent = add(parent, "pending") }
            val independent = add(null, "pending")
            assertEquals(listOf(independent, waiting), dao.deliveryBatch().map { it.first.eventId })
            assertEquals(27, dao.pendingCount())
        }
    }

    @Test fun onlyPermanentRejectionsStopAutomaticDelivery() {
        val invalid = ApiRejected(400, "invalid_request", "")
        assertEquals("invalid_request", invalid.permanentReason("inventory_inbound"))
        assertEquals(null, invalid.permanentReason("draft_saved"))
        assertEquals("envelope_too_large", ApiRejected(413, "invalid_request", "").permanentReason("inventory_inbound"))
        assertEquals(null, ApiRejected(429, "invalid_request", "").permanentReason("inventory_inbound"))
    }

    private fun row(id: String, revision: Int) = ConfirmedDraft(id, revision, "{}")
    private fun id() = UUID.randomUUID().toString()
}
