package ru.productionmf.v2

import android.content.Context
import android.net.Uri
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.util.UUID

private const val marker = "T13-supplier-original-"
private val source = marker.repeat(12_000)
private val parts = source.chunked(262_144)

internal suspend fun stageSupplierOriginal(context: Context, settings: ServerSettings, api: QualityRequest,
    workshop: String, password: String, signIn: suspend (String, String) -> Unit,
) {
    fun uuid() = UUID.randomUUID().toString()
    val login = "retention-ci"
    val temporary = uuid()
    val author = api("/employees", JSONObject().put("login", login).put("name", "T13")
        .put("role", "warehouse").put("temporaryPassword", temporary)
        .put("workshopIds", JSONArray(listOf(workshop))), uuid()).getString("employeeId")
    val shelf = api("/inventory/locations", JSONObject().put("workshopId", workshop).put("code", "T13"),
        uuid()).getString("locationId")
    val office = ServerFlowTest.Office(settings.origin)
    office.request("/auth/login", JSONObject().put("organizationId", settings.organizationId)
        .put("login", login).put("password", temporary))
    office.request("/auth/password", JSONObject().put("newPassword", password))
    signIn(login, password)
    val raw = CatalogItem(uuid(), "T13", "Synthetic", "raw", "kg")
    api("/items", raw.json(), raw.itemId)
    val receipt = office.request("/inventory/receipts", JSONObject().put("itemId", raw.itemId)
        .put("positionId", uuid()).put("lotId", uuid()).put("locationId", shelf).put("lotNumber", "T13")
        .put("supplier", "Synthetic").put("quantity", "1").put("packaging", JSONArray().put(JSONObject()
            .put("handlingUnitId", uuid()).put("code", "T13").put("kind", "Пакет").put("quantity", "1"))))
    assertEquals("applied", receipt.getString("processingStatus"))
    val caseId = receipt.getString("eventId")
    context.filesDir.resolve("loss-input").writeText("${raw.itemId}|$shelf")
    val uploads = OriginalUploads(context, settings, author, "supplier", caseId)
    val picked = File.createTempFile("synthetic-", ".txt", context.cacheDir)
    val id = try {
        picked.writeText(source)
        uploads.stage(Uri.fromFile(picked), emptyList())
    } finally {
        check(picked.delete())
    }
    context.filesDir.resolve("retention").writeText("$caseId|$author|${settings.deviceId}|$id")
}

internal suspend fun checkRetainedOriginal(context: Context, settings: ServerSettings, api: QualityRequest, phase: String) {
    val (caseId, author, device, fileId) = context.filesDir.resolve("retention").readText().split('|')
    assertEquals(device, settings.deviceId)
    val id = UUID.fromString(fileId)
    val owner = uploadOwner(settings, author, "supplier")
    val scope = sourceChecksum("$owner:$caseId")
    val uploads = OriginalUploads(context, settings, author, "supplier", caseId)
    val vault = Vault(context)
    val collection = "/incoming-quality/cases/$caseId/files"
    val file = "$collection/$id"
    fun local(queued: Boolean) {
        assertEquals(queued, vault.awaitingUpload(owner, id))
        val encrypted = context.noBackupFilesDir.resolve("$scope-$id.upload")
        assertFalse(context.noBackupFilesDir.resolve("$scope-$id.tmp").exists())
        RandomAccessFile(encrypted, "r").use { input ->
            fun frame(label: String): ByteArray {
                val size = input.readInt()
                require(size in 29..262_172)
                return vault.openUpload("$scope/$id/$label", ByteArray(size).also { input.readFully(it) })
            }
            val header = JSONObject(frame("manifest").decodeToString())
            assertEquals(4, header.length()) // #188 forwards this object to the strict PUT.
            assertEquals(sourceChecksum(source), header.getString("sha256"))
            assertEquals(source.length.toLong(), header.whole("sizeBytes"))
            parts.forEachIndexed { index, part -> assertArrayEquals(part.toByteArray(), frame(index.toString())) }
            assertEquals(input.length(), input.filePointer)
        }
        for (root in listOf(context.noBackupFilesDir, context.cacheDir, context.filesDir)) {
            root.walkTopDown().filter { it.isFile && it.length() >= marker.length }.forEach {
                assertFalse("Plaintext in ${it.name}", it.readText(Charsets.ISO_8859_1).contains(marker))
            }
        }
    }
    local(phase != "restored")
    when (phase) {
        "stage" -> return
        "partial", "lost" -> {
            val stop = if (phase == "partial") "$file/parts/0" else "$file/verify"
            val loss = IOException("T13 lost response")
            val failure = runCatching {
                uploads.resume(id, QualityRequest { path, body, key, method ->
                    val reply = api.request(path, body, key, method)
                    if (path == stop) throw loss
                    reply
                })
            }.exceptionOrNull()
            assertTrue("Unexpected transfer result: $failure", failure === loss)
            local(true)
            return
        }
        "confirm" -> uploads.resume(id, api, automatic = true)
        "restored" -> Unit
        else -> error("Unknown retention phase")
    }
    val reads = mutableListOf<JSONObject>()
    OriginalUploads.verifyLocalFiles(context, settings, author, "warehouse") { path ->
        assertEquals(collection, path)
        api(path).also { reads.add(it) }
    }
    val listed = reads.single().getJSONArray("files").objects().single()
    assertEquals(fileId, listed.getString("fileId"))
    assertEquals(author, listed.getString("authorId"))
    assertEquals("supplier", listed.getString("source"))
    assertFalse(listed.isNull("verifiedAt"))
    assertEquals(sourceChecksum(source), listed.getString("sha256"))
    assertEquals(source.length.toLong(), listed.whole("sizeBytes"))
    assertTrue(uploads.pending(listOf(listed)).isEmpty())
    parts.forEachIndexed { index, part ->
        assertArrayEquals(part.toByteArray(), Base64.decode(api("$file/parts/$index").getString("base64"), Base64.DEFAULT))
    }
    local(false)
}
