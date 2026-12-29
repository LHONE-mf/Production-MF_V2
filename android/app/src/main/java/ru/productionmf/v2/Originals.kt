package ru.productionmf.v2

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import android.system.Os
import android.system.OsConstants
import android.util.Base64
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.UUID

private const val partSize = 262_144
private val mediaTypePattern = Regex("[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+")
private fun MessageDigest.hex() = digest().joinToString("") { "%02x".format(it) }
private fun InputStream.part(buffer: ByteArray): Int {
    var count = 0
    while (count < buffer.size) {
        val next = read(buffer, count, buffer.size - count)
        if (next < 0) break
        count += next
    }
    return count
}

internal data class OriginalManifest(val name: String, val mediaType: String, val size: Long, val sha256: String) {
    fun json() = JSONObject().put("name", name).put("mediaType", mediaType).put("sizeBytes", size).put("sha256", sha256)
}

private fun ContentResolver.manifest(uri: Uri): OriginalManifest {
    var declared: Long? = null
    val name = query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { rows ->
        if (!rows.moveToFirst()) return@use null
        val sizeColumn = rows.getColumnIndex(OpenableColumns.SIZE)
        if (sizeColumn >= 0 && !rows.isNull(sizeColumn)) declared = rows.getLong(sizeColumn).takeIf { it >= 0 }
        rows.getColumnIndex(OpenableColumns.DISPLAY_NAME).takeIf { it >= 0 }?.let(rows::getString)
    }?.takeIf { it.isNotBlank() } ?: "original"
    require(name.length <= 255) { "Слишком длинное имя оригинала" }
    val mediaType = getType(uri)?.takeIf(mediaTypePattern::matches) ?: "application/octet-stream"
    val hash = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(partSize)
    var size = 0L
    requireNotNull(openInputStream(uri)) { "Не удалось открыть оригинал" }.use { input ->
        while (true) {
            val length = input.part(buffer)
            if (length == 0) break
            hash.update(buffer, 0, length)
            size += length
        }
    }
    require(declared == null || declared == size) { "Неполный оригинал" }
    require(size > 0) { "Выберите непустой оригинал" }
    return OriginalManifest(name, mediaType, size, hash.hex())
}

private val transferLock = Mutex()

internal fun uploadOwner(settings: ServerSettings, author: String, source: String) =
    "${settings.scope}:${settings.deviceId}:$author:$source"

internal class OriginalUploads(
    private val context: Context, settings: ServerSettings, private val author: String,
    private val source: String, private val caseId: String,
) {
    private val vault = Vault(context)
    private val directory = context.noBackupFilesDir
    private val owner = uploadOwner(settings, author, source)
    private val scope = sourceChecksum("$owner:$caseId")
    private val path = "/incoming-quality/cases/$caseId/files"
    private fun file(id: UUID) = File(directory, "$scope-$id.upload")

    private fun RandomAccessFile.readFrame(key: String): ByteArray {
        val length = readInt()
        require(length in 29..(partSize + 28)) { "Повреждён локальный оригинал" }
        return vault.openUpload("$scope/$key", ByteArray(length).also { readFully(it) })
    }

    private fun RandomAccessFile.header(id: UUID) = JSONObject(readFrame("$id/manifest").decodeToString())

    suspend fun pending(files: List<JSONObject>) = withContext(Dispatchers.IO) {
        val verified = files.filterNot { it.isNull("verifiedAt") }.map { it.getString("fileId") }.toSet()
        checkNotNull(directory.listFiles()).filter { it.name.startsWith("$scope-") && it.extension == "upload" }
            .map { UUID.fromString(it.nameWithoutExtension.removePrefix("$scope-")) }
            .filterNot { it.toString() in verified }
            .associateWith { id ->
                try {
                    RandomAccessFile(file(id), "r").use { input ->
                        val header = input.header(id)
                        OriginalManifest(header.getString("name"), header.getString("mediaType"),
                            header.whole("sizeBytes"), header.getString("sha256"))
                    }
                } catch (_: Exception) {
                    // Keep unreadable originals and allow other transfers to recover independently.
                    null
                }
            }
    }

    // A pre-upgrade file has only a hashed scope. Rebuild its lookup when the case is opened.
    suspend fun indexPending(files: Map<UUID, OriginalManifest?>) = withContext(Dispatchers.IO) {
        val missing = files.filter { (id, manifest) -> manifest != null && !vault.awaitingUpload(owner, id) }
        missing.keys.forEach { vault.rememberUpload(owner, it, caseId) }
        missing.isNotEmpty()
    }

    suspend fun stage(uri: Uri, files: List<JSONObject>): UUID = withContext(Dispatchers.IO) {
        val content = context.contentResolver
        val manifest = try {
            content.manifest(uri)
        } catch (failure: IOException) {
            throw IllegalArgumentException("Не удалось прочитать оригинал", failure)
        }
        pending(files).entries.firstOrNull { it.value == manifest }?.let { return@withContext it.key }
        val count = (manifest.size - 1) / partSize + 1
        require(directory.usableSpace >= manifest.size + count * 32 + 8192) {
            "Недостаточно места для полного оригинала"
        }
        val id = UUID.randomUUID()
        val temp = File(directory, "$scope-$id.tmp")
        try {
            RandomAccessFile(temp, "rw").use { output ->
                fun writeFrame(label: String, bytes: ByteArray) {
                    val sealed = vault.sealUpload("$scope/$id/$label", bytes)
                    output.writeInt(sealed.size)
                    output.write(sealed)
                }
                writeFrame("manifest", manifest.json().toString().toByteArray())
                val hash = MessageDigest.getInstance("SHA-256")
                requireNotNull(content.openInputStream(uri)) { "Не удалось открыть оригинал" }.use { input ->
                    for (part in 0 until count) {
                        val bytes = ByteArray(minOf(partSize.toLong(), manifest.size - part * partSize).toInt())
                        require(input.part(bytes) == bytes.size) { "Оригинал изменился при чтении" }
                        hash.update(bytes)
                        writeFrame(part.toString(), bytes)
                    }
                    require(input.read() == -1 && hash.hex() == manifest.sha256) { "Оригинал изменился при чтении" }
                }
                output.fd.sync()
            }
            vault.rememberUpload(owner, id, caseId)
            require(temp.renameTo(file(id))) { "Не удалось сохранить оригинал" }
            val fd = Os.open(directory.path, OsConstants.O_RDONLY, 0)
            try {
                Os.fsync(fd)
            } finally {
                Os.close(fd)
            }
            id
        } catch (failure: IOException) {
            throw IllegalArgumentException("Не удалось сохранить полный оригинал. Проверьте место на устройстве", failure)
        } finally {
            temp.delete()
        }
    }

    suspend fun resume(id: UUID, api: QualityRequest, automatic: Boolean = false) = withContext(Dispatchers.IO) {
        transferLock.withLock {
            if (automatic && !vault.awaitingUpload(owner, id)) return@withLock
            if (!automatic && file(id).exists()) vault.rememberUpload(owner, id, caseId)
            transfer(id, api)
            vault.finishUpload(owner, id)
        }
    }

    private fun matches(id: UUID, manifest: JSONObject, reply: JSONObject) =
        reply.getString("fileId") == id.toString() && reply.getString("authorId") == author &&
            reply.getString("source") == source && reply.whole("sizeBytes") == manifest.whole("sizeBytes") &&
            listOf("sha256", "name", "mediaType").all { reply.getString(it) == manifest.getString(it) }

    internal suspend fun verifiedUpload(id: UUID, get: suspend (String) -> JSONObject): File? {
        val local = file(id)
        val manifest = RandomAccessFile(local, "r").use { it.header(id) }
        val receipt = get(path).getJSONArray("files").objects().singleOrNull {
            it.getString("fileId") == id.toString()
        } ?: return null
        if (!matches(id, manifest, receipt) || receipt.isNull("verifiedAt")) return null
        java.time.Instant.parse(receipt.getString("verifiedAt"))
        return local
    }

    private suspend fun transfer(id: UUID, api: QualityRequest) {
        val route = "$path/$id"
        RandomAccessFile(file(id), "r").use { input ->
            val manifest = input.header(id)
            val size = manifest.whole("sizeBytes")
            val count = (size - 1) / partSize + 1
            val saved = api.request(route, manifest, null, "PUT")
            require(matches(id, manifest, saved)) { "Сервер вернул другой оригинал" }
            if (!saved.isNull("verifiedAt")) return
            val next = if (saved.has("nextPart")) saved.whole("nextPart") else 0L
            require(next in 0..count)
            // Each full frame has a four-byte length, a 12-byte IV and a 16-byte tag.
            input.seek(input.filePointer + next * (partSize + 32L))
            for (part in next until count) {
                val bytes = input.readFrame("$id/$part")
                val body = JSONObject().put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP))
                val ack = api.request("$route/parts/$part", body, null, "PUT")
                require(ack.getBoolean("stored") && ack.whole("part") == part)
            }
            val verified = api("$route/verify", JSONObject())
            require(matches(id, manifest, verified) && !verified.isNull("verifiedAt")) { "Оригинал не подтверждён" }
        }
    }
}

internal suspend fun downloadOriginal(context: Context, api: QualityRequest, path: String, file: JSONObject, uri: Uri) =
    withContext(Dispatchers.IO) {
        require(!file.isNull("verifiedAt"))
        val parts = "$path/${file.getString("fileId")}/parts/"
        val size = file.whole("sizeBytes")
        require(size > 0)
        val count = (size - 1) / partSize + 1
        val hash = MessageDigest.getInstance("SHA-256")
        val vault = Vault(context)
        val transfer = UUID.randomUUID()
        val temp = File.createTempFile("original-", ".part", context.cacheDir)
        RandomAccessFile(temp, "rw").use { staged ->
            // Keep only the open descriptor, even if Android kills the process mid-transfer.
            check(temp.delete())
            for (part in 0 until count) {
                val bytes = Base64.decode(api(parts + part).getString("base64"), Base64.DEFAULT)
                require(bytes.size.toLong() == minOf(partSize.toLong(), size - part * partSize)) {
                    "Неполная часть оригинала"
                }
                hash.update(bytes)
                val sealed = vault.sealDownloadPart("$transfer/$part", bytes)
                staged.writeInt(sealed.size)
                staged.write(sealed)
            }
            require(hash.hex() == file.getString("sha256")) { "Проверка целостности оригинала не пройдена" }
            staged.seek(0)
            requireNotNull(context.contentResolver.openOutputStream(uri, "wt")) { "Не удалось открыть файл для записи" }.use { output ->
                for (part in 0 until count) {
                    val sealed = ByteArray(staged.readInt())
                    staged.readFully(sealed)
                    output.write(vault.openDownloadPart("$transfer/$part", sealed))
                }
            }
        }
    }

@Composable
internal fun OriginalControls(caseId: String, canUpload: Boolean, busy: Boolean,
    run: (suspend (QualityRequest) -> Unit) -> Unit, changed: (List<JSONObject>) -> Unit = {},
) {
    val context = LocalContext.current
    var pending by remember(caseId) { mutableStateOf(emptyMap<UUID, OriginalManifest?>()) }
    val path = "/incoming-quality/cases/$caseId/files"
    var files by remember { mutableStateOf(emptyList<JSONObject>()) }
    var chosen by remember { mutableStateOf<Uri?>(null) }
    var target by remember { mutableStateOf<JSONObject?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { source -> chosen = source }
    val save = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
        val file = target
        if (uri != null && file != null) run { api ->
            downloadOriginal(context, api, path, file, uri)
            target = null
        }
    }

    suspend fun load(api: QualityRequest) {
        files = api(path).getJSONArray("files").objects()
        if (canUpload) {
            val uploads = api.uploads(caseId)
            pending = uploads.pending(files)
            if (uploads.indexPending(pending)) QueueDeliveryWorker.schedule(context)
        }
        changed(files.filter { !it.isNull("verifiedAt") })
    }

    suspend fun send(uploads: OriginalUploads, id: UUID, api: QualityRequest) {
        try {
            uploads.resume(id, api)
        } finally {
            QueueDeliveryWorker.schedule(context)
        }
        load(api)
    }

    var requested by remember(caseId) { mutableStateOf(false) }
    LaunchedEffect(caseId, busy) {
        if (!busy && !requested) {
            requested = true
            run { load(it) }
        }
    }
    Text("Оригиналы документов")
    files.forEach { file ->
        val name = file.getString("name")
        if (file.isNull("verifiedAt")) Text("$name · Ожидает передачи и проверки")
        else OutlinedButton(enabled = !busy, onClick = { target = file; save.launch(name) }) { Text("Скачать $name") }
    }
    OutlinedButton(enabled = !busy, onClick = { run { load(it) } }) { Text("Обновить документы") }
    if (canUpload) {
        OutlinedButton(enabled = !busy, onClick = { picker.launch(arrayOf("*/*")) }) { Text("Выбрать оригинал") }
        pending.forEach { (id, manifest) ->
            if (manifest == null) {
                Text("Не удалось открыть сохранённый оригинал")
                return@forEach
            }
            OutlinedButton(enabled = !busy, onClick = { run { api ->
                send(api.uploads(caseId), id, api)
            } }) { Text("Продолжить передачу ${manifest.name}") }
        }
        chosen?.let { uri ->
            OutlinedButton(enabled = !busy, onClick = { run { api ->
                val uploads = api.uploads(caseId)
                val id = uploads.stage(uri, files)
                chosen = null
                pending = uploads.pending(files)
                send(uploads, id, api)
            } }) { Text("Передать выбранный оригинал") }
        }
    }
}
