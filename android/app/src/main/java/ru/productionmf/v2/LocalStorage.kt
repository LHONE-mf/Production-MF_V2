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
import androidx.room.Room
import androidx.room.RoomDatabase
import net.zetetic.database.sqlcipher.SupportOpenHelperFactory
import org.json.JSONObject
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.UUID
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

    fun sign(deviceId: String, nonce: String): String = Signature.getInstance("SHA256withECDSA").run {
        initSign(entry(deviceId).privateKey)
        update(Base64.decode(nonce, Base64.URL_SAFE or Base64.NO_WRAP))
        b64(sign())
    }
}

class Vault(context: Context) {
    private val preferences = context.getSharedPreferences("encrypted_c11", Context.MODE_PRIVATE)

    private fun aes(name: String): SecretKey = synchronized(keyLock) {
        val alias = prefix + name
        val store = keys()
        (store.getKey(alias, null) as SecretKey?) ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, keystore).run {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build())
            generateKey()
        }
    }

    private fun seal(name: String, bytes: ByteArray, key: String = "settings"): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, aes(key))
        cipher.updateAAD(name.toByteArray())
        return b64(cipher.iv + cipher.doFinal(bytes))
    }

    private fun read(name: String, key: String = "settings"): ByteArray? {
        val stored = preferences.getString(name, null) ?: return null
        val bytes = Base64.decode(stored, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, aes(key), GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
        cipher.updateAAD(name.toByteArray())
        return cipher.doFinal(bytes.copyOfRange(12, bytes.size))
    }

    private fun save(name: String, bytes: ByteArray, key: String = "settings") {
        check(preferences.edit().putString(name, seal(name, bytes, key)).commit())
    }

    fun settings(): ServerSettings? = read("server")?.let { ServerSettings.from(JSONObject(it.decodeToString())) }
    fun saveSettings(settings: ServerSettings) = save("server", settings.json().toString().toByteArray())
    fun session(): String? = read("session")?.decodeToString()
    fun saveSession(token: String) = save("session", token.toByteArray())
    fun clearSession() { check(preferences.edit().remove("session").commit()) }

    fun deviceId(instance: String, org: String): String = synchronized(keyLock) {
        val name = "device.$instance.$org"
        read(name)?.decodeToString() ?: UUID.randomUUID().toString().also { save(name, it.toByteArray()) }
    }

    fun queueLogout(settings: ServerSettings, token: String): String {
        val id = UUID.randomUUID().toString()
        val name = "logout.$id"
        val payload = settings.json().put("token", token).toString().toByteArray()
        check(preferences.edit().putString(name, seal(name, payload)).remove("session").commit())
        return id
    }

    fun pendingIds() = preferences.all.keys.filter { it.startsWith("logout.") }.map { it.removePrefix("logout.") }
    fun pendingLogout(id: String) = read("logout.$id")?.let { JSONObject(it.decodeToString()) }
    fun finishLogout(id: String) { check(preferences.edit().remove("logout.$id").commit()) }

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
}

@Database(entities = [LocalProfile::class], version = 1)
abstract class ProfileDatabase : RoomDatabase() {
    abstract fun profiles(): ProfileDao
}

suspend fun storeProfile(context: Context, vault: Vault, settings: ServerSettings, id: String, profile: JSONObject) {
    val scope = digest("${settings.scope}:$id")
    System.loadLibrary("sqlcipher")
    val passphrase = vault.roomPassphrase(scope)
    val db = Room.databaseBuilder(context, ProfileDatabase::class.java, "profile-$scope.db")
        .openHelperFactory(SupportOpenHelperFactory(passphrase)).build()
    try {
        db.profiles().save(LocalProfile(id, profile.toString()))
    } finally {
        db.close()
        passphrase.fill(0)
    }
}
