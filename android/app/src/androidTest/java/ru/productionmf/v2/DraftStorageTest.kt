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
        store.saveDraft(DraftEdit(id, 0, null, DraftSpec("Черновик", "Сохранён без Wi-Fi")), permit) { anchor }
        // ProfileStore closes SQLCipher after each operation. A new Vault and Room instance reopen the same file.
        val before = store.use { it.drafts().pending(10).single() }
        val reopened = ProfileStore(context, Vault(context), settings, author)
        assertEquals(before, reopened.use { it.drafts().pending(10).single() })
        assertEquals(id, reopened.draftViews().single().version.id)
        assertEquals("Сохранено локально", reopened.draftViews().single().status)
        val replacement = ProfileStore(context, Vault(context), settings, id())
        assertTrue(replacement.draftViews().isEmpty())
        assertTrue(replacement.use { it.drafts().pending(10) }.isEmpty())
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

    private fun row(id: String, revision: Int) = ConfirmedDraft(id, revision, "{}")
    private fun id() = UUID.randomUUID().toString()
}
