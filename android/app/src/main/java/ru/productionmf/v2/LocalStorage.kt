package ru.productionmf.v2

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import net.zetetic.database.sqlcipher.SupportOpenHelperFactory
import org.json.JSONObject
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private val keyLock = Any()
private const val keystore = "AndroidKeyStore"
private const val prefix = "productionmf.v2."
private fun keys() = KeyStore.getInstance(keystore).apply { load(null) }
private fun b64(bytes: ByteArray) = Base64.encodeToString(bytes, Base64.NO_WRAP)
private fun digest(value: String) = MessageDigest.getInstance("SHA-256").digest(value.toByteArray())
    .joinToString("") { "%02x".format(it) }

data class ServerSettings(
    val origin: String, val environment: String, val instanceId: String,
    val organizationId: String, val deviceId: String,
) {
    val scope: String get() = digest("$environment:$instanceId:$organizationId")
    fun json() = JSONObject().put("origin", origin).put("environment", environment).put("instanceId", instanceId)
        .put("organizationId", organizationId).put("deviceId", deviceId)

    companion object {
        fun from(json: JSONObject) = ServerSettings(
            json.getString("origin"), json.getString("environment"), json.getString("instanceId"),
            json.getString("organizationId"), json.getString("deviceId"),
        )
    }
}

object DeviceIdentity {
    private fun entry(deviceId: String): KeyStore.PrivateKeyEntry = synchronized(keyLock) {
        val alias = prefix + "device." + deviceId
        val store = keys()
        if (!store.containsAlias(alias)) {
            KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, keystore).apply {
                initialize(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
                    .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_SHA256).build())
                generateKeyPair()
            }
        }
        keys().getEntry(alias, null) as KeyStore.PrivateKeyEntry
    }

    fun publicKey(deviceId: String) = b64(entry(deviceId).certificate.publicKey.encoded)

    fun sign(deviceId: String, nonce: String) = signBytes(deviceId, Base64.decode(nonce, Base64.URL_SAFE or Base64.NO_WRAP))

    fun signBytes(deviceId: String, bytes: ByteArray): String = Signature.getInstance("SHA256withECDSA").run {
        initSign(entry(deviceId).privateKey)
        update(bytes)
        b64(sign())
    }
}

class Vault(context: Context) {
    private val preferences = context.getSharedPreferences("encrypted_c11", Context.MODE_PRIVATE)

    private fun aes(name: String, create: Boolean = true): SecretKey = synchronized(keyLock) {
        val alias = prefix + name
        val store = keys()
        (store.getKey(alias, null) as SecretKey?) ?: run {
            check(create)
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, keystore).run {
                init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256).build())
                generateKey()
            }
        }
    }

    private fun seal(name: String, bytes: ByteArray, key: String = "settings") =
        b64(encrypt(name, bytes, key))

    private fun encrypt(name: String, bytes: ByteArray, key: String): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, aes(key))
        cipher.updateAAD(name.toByteArray())
        return cipher.iv + cipher.doFinal(bytes)
    }

    private fun read(name: String, key: String = "settings"): ByteArray? {
        val stored = preferences.getString(name, null) ?: return null
        return decrypt(name, Base64.decode(stored, Base64.NO_WRAP), key)
    }

    // Discovery only. Progress and completion always come from the server.
    internal fun hasUploadHints() = preferences.all.keys.any { it.startsWith("upload.") }

    private fun uploadPrefix(owner: String) = "upload.${digest(owner)}."

    internal fun rememberUpload(owner: String, id: UUID, caseId: String) {
        val key = uploadPrefix(owner) + id
        if (!preferences.contains(key)) save(key, caseId.toByteArray(), "upload")
    }

    internal fun uploadCases(owner: String): Map<UUID, String> {
        val prefix = uploadPrefix(owner)
        return preferences.all.keys.filter { it.startsWith(prefix) }.mapNotNull { key ->
            runCatching {
                UUID.fromString(key.removePrefix(prefix)) to checkNotNull(read(key, "upload")).decodeToString()
            }.getOrNull()
        }.toMap()
    }

    internal fun updateUploads(owner: String?): Map<UUID, String> {
        val hints = preferences.all.keys.filter { it.startsWith("upload.") }.toSet()
        if (owner == null) {
            check(hints.isEmpty())
            return emptyMap()
        }
        val cases = uploadCases(owner)
        check(hints == cases.keys.map { uploadPrefix(owner) + it }.toSet())
        return cases
    }

    internal fun awaitingUpload(owner: String, id: UUID) = preferences.contains(uploadPrefix(owner) + id)

    internal fun finishUpload(owner: String, id: UUID) {
        check(preferences.edit().remove(uploadPrefix(owner) + id).commit())
    }

    internal fun sealUpload(id: String, bytes: ByteArray) = encrypt(id, bytes, "upload")
    internal fun openUpload(id: String, bytes: ByteArray) = decrypt(id, bytes, "upload")

    internal fun sealDownloadPart(id: String, bytes: ByteArray) = encrypt(id, bytes, "download")
    internal fun openDownloadPart(id: String, bytes: ByteArray) = decrypt(id, bytes, "download")

    private fun decrypt(name: String, bytes: ByteArray, key: String): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, aes(key, create = false), GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
        cipher.updateAAD(name.toByteArray())
        return cipher.doFinal(bytes.copyOfRange(12, bytes.size))
    }

    private fun save(name: String, bytes: ByteArray, key: String = "settings") {
        check(preferences.edit().putString(name, seal(name, bytes, key)).commit())
    }

    internal fun pendingDamage(owner: String) = read("damage.${digest(owner)}")?.decodeToString()

    @Synchronized
    internal fun rememberDamage(owner: String, data: String) {
        val existing = pendingDamage(owner)
        if (existing == null) save("damage.${digest(owner)}", data.toByteArray())
        else check(existing == data)
    }

    @Synchronized
    internal fun finishDamage(owner: String, data: String) {
        if (pendingDamage(owner) == data) check(preferences.edit().remove("damage.${digest(owner)}").commit())
    }

    fun settings(): ServerSettings? = read("server")?.let { ServerSettings.from(JSONObject(it.decodeToString())) }
    fun saveSettings(settings: ServerSettings) = save("server", settings.json().toString().toByteArray())
    fun session(): String? = read("session")?.decodeToString()
    @Synchronized
    fun saveSession(token: String) {
        check(preferences.edit().putString("session", seal("session", token.toByteArray())).remove("active_permit").remove("queue_owner").commit())
    }

    @Synchronized
    fun clearSession() { check(preferences.edit().remove("session").remove("active_permit").remove("queue_owner").commit()) }

    fun activePermit(token: String): JSONObject? = read("active_permit")?.let {
        JSONObject(it.decodeToString()).takeIf { value -> value.getString("session") == digest(token) }
            ?.getJSONObject("permit")
    }

    @Synchronized
    fun savePermit(token: String, permit: JSONObject) {
        check(session() == token)
        save("active_permit", JSONObject().put("session", digest(token)).put("permit", permit).toString().toByteArray())
    }

    @Synchronized
    fun invalidatePermit(token: String, permitId: String) {
        val current = activePermit(token) ?: return
        if (current.getJSONObject("claims").getString("permitId") == permitId) {
            savePermit(token, current.put("invalidated", true))
        }
    }

    @Synchronized
    fun clearPermit() { check(preferences.edit().remove("active_permit").commit()) }

    fun deviceId(instance: String, org: String): String = synchronized(keyLock) {
        val name = "device.$instance.$org"
        read(name)?.decodeToString() ?: UUID.randomUUID().toString().also { save(name, it.toByteArray()) }
    }

    @Synchronized
    fun queueLogout(settings: ServerSettings, token: String): String {
        val id = UUID.randomUUID().toString()
        val name = "logout.$id"
        val payload = settings.json().put("token", token).toString().toByteArray()
        check(preferences.edit().putString(name, seal(name, payload)).remove("session").remove("active_permit").remove("queue_owner").commit())
        return id
    }

    fun pendingIds() = preferences.all.keys.filter { it.startsWith("logout.") }.map { it.removePrefix("logout.") }
    fun pendingLogout(id: String) = read("logout.$id")?.let { JSONObject(it.decodeToString()) }
    fun finishLogout(id: String) { check(preferences.edit().remove("logout.$id").commit()) }

    private fun queueKey(settings: ServerSettings, author: String) = "queue." + digest("${settings.scope}:$author")

    fun registerQueue(settings: ServerSettings, employeeId: String) {
        val key = queueKey(settings, employeeId)
        save(key, settings.json().put("author", employeeId).toString().toByteArray())
    }

    fun queueScopes() = preferences.all.keys.filter { it.startsWith("queue.") }.sorted().mapNotNull { key ->
        runCatching {
            val data = JSONObject(checkNotNull(read(key)).decodeToString())
            QueueScope(key, ServerSettings.from(data), data.getString("author"))
        }.getOrNull()
    }

    @Synchronized
    fun bindQueueOwner(token: String, author: String) {
        check(session() == token)
        val value = "${digest(token)}:$author"
        if (read("queue_owner")?.decodeToString() != value) save("queue_owner", value.toByteArray())
    }

    fun activeQueue(settings: ServerSettings, author: String): Boolean {
        val activeSettings = settings() ?: return false
        if (activeSettings.scope != settings.scope) return false
        val session = session() ?: return false
        val owner = read("queue_owner")?.decodeToString()?.split(':', limit = 2)?.let {
            it.getOrNull(1)?.takeIf { _ -> it[0] == digest(session) }
        } ?: activePermit(session)?.getJSONObject("claims")?.optString("authorId")
        return owner.isNullOrEmpty() || owner == author
    }

    fun publishQueueCount(settings: ServerSettings, author: String, count: Int) {
        save("stats.${queueKey(settings, author)}", count.toString().toByteArray())
    }

    fun otherQueueCount(settings: ServerSettings, author: String): Int =
        queueScopes().filter { it.settings.scope == settings.scope && it.author != author }
            .sumOf { read("stats.${it.key}")?.decodeToString()?.toIntOrNull() ?: 0 }

    private fun criticalKey(settings: ServerSettings, author: String, address: String): String =
        "critical." + digest("${settings.scope}:${settings.deviceId}:$author:$address")

    internal fun criticalStart(settings: ServerSettings, author: String, address: String): JSONObject? =
        criticalKey(settings, author, address).let { name ->
            read(name, queueKey(settings, author))?.let { JSONObject(it.decodeToString()) }
        }

    @Synchronized
    internal fun saveCriticalStart(settings: ServerSettings, token: String, author: String, address: String, value: JSONObject) {
        check(session() == token)
        val name = criticalKey(settings, author, address)
        save(name, value.toString().toByteArray(), queueKey(settings, author))
    }

    internal fun updateProfiles(): Set<String> {
        val names = preferences.all.keys
        val profiles = names.filter { it.startsWith("room.") }.map { it.removePrefix("room.") }.toSet()
        // Some read-only profiles never register an outbox. Every registered queue must resolve.
        val queues = queueScopes()
        check(queues.size == names.count { it.startsWith("queue.") })
        for (queue in queues) {
            check(queue.key == queueKey(queue.settings, queue.author))
            check(queue.key.removePrefix("queue.") in profiles)
        }
        return profiles
    }

    // Critical-start retry records have no reversible operation index.
    internal fun hasUnresolvedCommands() = preferences.all.keys.any {
        it.startsWith("critical.") || it.startsWith("logout.")
    }

    internal fun existingPassphrase(scope: String) = checkNotNull(read("room.$scope", "room.$scope"))

    fun roomPassphrase(scope: String): ByteArray = synchronized(keyLock) {
        val name = "room.$scope"
        read(name, name) ?: ByteArray(32).also {
            SecureRandom().nextBytes(it)
            save(name, it, name)
        }
    }
}

@Entity(tableName = "profile")
data class LocalProfile(@PrimaryKey val employeeId: String, val confirmedJson: String)

@Dao
interface ProfileDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun save(profile: LocalProfile)

    @Query("SELECT * FROM profile WHERE employeeId = :id")
    suspend fun get(id: String): LocalProfile?
}

@Database(
    entities = [LocalProfile::class, LocalDraft::class, DraftOriginal::class, DraftOutbox::class, ConfirmedDraft::class, LocalCursor::class, RestoreVariant::class],
    version = 3,
)
abstract class ProfileDatabase : RoomDatabase() {
    abstract fun profiles(): ProfileDao
    abstract fun drafts(): DraftDao
}

private val draftMigration = object : Migration(1, 2) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("CREATE TABLE local_drafts (id TEXT NOT NULL PRIMARY KEY, eventId TEXT NOT NULL, revision INTEGER NOT NULL, updatedAt TEXT NOT NULL, spec TEXT NOT NULL)")
        db.execSQL("CREATE TABLE draft_originals (ordinal INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, eventId TEXT NOT NULL, original TEXT NOT NULL)")
        db.execSQL("CREATE UNIQUE INDEX index_draft_originals_eventId ON draft_originals (eventId)")
        db.execSQL("CREATE TABLE draft_outbox (eventId TEXT NOT NULL PRIMARY KEY, delivery TEXT NOT NULL, processing TEXT NOT NULL)")
        db.execSQL("CREATE TABLE confirmed_drafts (id TEXT NOT NULL PRIMARY KEY, revision INTEGER NOT NULL, json TEXT NOT NULL)")
        db.execSQL("CREATE TABLE sync_cursors (stream TEXT NOT NULL PRIMARY KEY, cursor TEXT NOT NULL)")
    }
}

private val backupMigration = object : Migration(2, 3) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE draft_outbox ADD COLUMN backupId TEXT")
        db.execSQL("ALTER TABLE draft_outbox ADD COLUMN restoreTicket TEXT")
        db.execSQL("ALTER TABLE draft_outbox ADD COLUMN reasonCode TEXT")
        db.execSQL("CREATE TABLE restore_variants (eventId TEXT NOT NULL, sha256 TEXT NOT NULL, original TEXT NOT NULL, backupId TEXT NOT NULL, PRIMARY KEY(eventId, sha256))")
    }
}

// WorkManager and the UI create separate Room instances for the same encrypted file.
private val profileLocks = ConcurrentHashMap<String, Mutex>()
internal fun profileLock(scope: String) = profileLocks.computeIfAbsent(scope) { Mutex() }

class ProfileStore(context: Context, private val vault: Vault, settings: ServerSettings, val employeeId: String) {
    private val context = context.applicationContext
    private val scope = digest("${settings.scope}:$employeeId")
    private val fileLock = profileLock(scope)

    suspend fun <T> use(block: suspend (ProfileDatabase) -> T): T = fileLock.withLock {
        withContext(Dispatchers.IO) {
            System.loadLibrary("sqlcipher")
            val passphrase = vault.roomPassphrase(scope)
            try {
                val db = Room.databaseBuilder(context, ProfileDatabase::class.java, "profile-$scope.db")
                    .openHelperFactory(SupportOpenHelperFactory(passphrase)).addMigrations(draftMigration, backupMigration).build()
                try {
                    // Room can resume a cancelled caller before its transaction coroutine finishes rollback.
                    coroutineScope { block(db) }
                } finally {
                    db.close()
                }
            } finally {
                passphrase.fill(0)
            }
        }
    }
}
