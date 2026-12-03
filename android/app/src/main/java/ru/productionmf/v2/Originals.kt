package ru.productionmf.v2

import android.content.ContentResolver
import android.net.Uri
import android.provider.OpenableColumns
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
import org.json.JSONObject
import java.io.InputStream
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

private data class OriginalManifest(val name: String, val mediaType: String, val size: Long, val sha256: String) {
    fun json() = JSONObject().put("name", name).put("mediaType", mediaType).put("sizeBytes", size).put("sha256", sha256)
}

private fun ContentResolver.manifest(uri: Uri): OriginalManifest {
    val name = query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { rows ->
        if (rows.moveToFirst()) rows.getString(0) else null
    }?.takeIf { it.isNotBlank() } ?: "original"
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
    require(size > 0) { "Выберите непустой оригинал" }
    return OriginalManifest(name, mediaType, size, hash.hex())
}

@Composable
internal fun OriginalControls(caseId: String, canUpload: Boolean, busy: Boolean,
    run: (suspend (QualityRequest) -> Unit) -> Unit, changed: (List<JSONObject>) -> Unit = {},
) {
    val content = LocalContext.current.contentResolver
    val path = "/incoming-quality/cases/$caseId/files"
    var files by remember { mutableStateOf(emptyList<JSONObject>()) }
    var chosen by remember { mutableStateOf<Uri?>(null) }
    var target by remember { mutableStateOf<JSONObject?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { source -> chosen = source }
    val save = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
        val file = target
        if (uri != null && file != null) run { api ->
            withContext(Dispatchers.IO) {
                val filePath = "$path/${file.getString("fileId")}/parts/"
                val size = file.whole("sizeBytes")
                val hash = MessageDigest.getInstance("SHA-256")
                var received = 0L
                requireNotNull(content.openOutputStream(uri, "w")) { "Не удалось открыть файл для записи" }.use { output ->
                    for (part in 0 until (size + partSize - 1) / partSize) {
                        val bytes = Base64.decode(api(filePath + part).getString("base64"), Base64.DEFAULT)
                        received += bytes.size
                        hash.update(bytes)
                        output.write(bytes)
                    }
                }
                require(received == size && hash.hex() == file.getString("sha256")) { "Проверка целостности оригинала не пройдена" }
            }
            target = null
        }
    }

    suspend fun load(api: QualityRequest) {
        files = api(path).getJSONArray("files").objects()
        changed(files.filter { !it.isNull("verifiedAt") })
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
        chosen?.let { uri ->
            OutlinedButton(enabled = !busy, onClick = { run { api ->
                val manifest = withContext(Dispatchers.IO) { content.manifest(uri) }
                load(api)
                val fileId = files.find { it.isNull("verifiedAt") && it.getString("name") == manifest.name &&
                    it.getString("sha256") == manifest.sha256 && it.getString("mediaType") == manifest.mediaType }
                    ?.getString("fileId") ?: UUID.randomUUID().toString()
                val file = "$path/$fileId"
                api.request(file, manifest.json(), null, "PUT")
                withContext(Dispatchers.IO) {
                    requireNotNull(content.openInputStream(uri)).use { input ->
                        val buffer = ByteArray(partSize)
                        var part = 0
                        while (true) {
                            val length = input.part(buffer)
                            if (length == 0) break
                            val encoded = Base64.encodeToString(buffer, 0, length, Base64.NO_WRAP)
                            api.request("$file/parts/$part", JSONObject().put("base64", encoded), null, "PUT")
                            part++
                        }
                    }
                }
                api("$file/verify", JSONObject())
                load(api)
                chosen = null
            } }) { Text("Передать выбранный оригинал") }
        }
    }
}
