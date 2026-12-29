package ru.productionmf.v2

import android.content.Context
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import java.time.Instant
import java.util.UUID

internal suspend fun stageLoss(context: Context, api: WifiApi, settings: ServerSettings, token: String, sync: DraftSync) {
    val (item, shelf) = context.filesDir.resolve("loss-input").readText().split('|')
    val permit = checkNotNull(sync.savedPermit())
    val store = sync.store(permit.author)
    fun uuid() = UUID.randomUUID().toString()
    suspend fun record(code: String) {
        val receipt = InboundReceipt(uuid(), uuid(), item, code, null, "CI", "CI", shelf, "1", true,
            Instant.ofEpochMilli(permit.issuedAt).toString(), null, null,
            listOf(InboundPackage(uuid(), code, "Пакет", "1")), arrivalAtCapture = true)
        store.saveInbound(uuid(), receipt, permit) { permitClock(context) }
    }
    record("T16-backed")
    val saved = store.use { it.drafts().pending(2).single() }
    PrivateBackup(api, settings, token).upload(store)
    record("T16-local")
    val missing = store.use { db ->
        val dao = db.drafts()
        assertEquals(saved.eventId, dao.outbox(saved.eventId)?.backupId)
        dao.awaitingBackup(2).single().also { assertEquals("pending", dao.outbox(it.eventId)?.processing) }
    }
    context.filesDir.resolve("loss").writeText(listOf(saved.eventId, missing.eventId, sourceChecksum(saved.original),
        permit.author, settings.deviceId).joinToString("|"))
}

private suspend fun denied(status: Int, request: suspend () -> JSONObject) {
    val error = runCatching { request() }.exceptionOrNull()
    assertEquals(status, (error as? ApiRejected)?.status)
}

internal suspend fun revokeLostDevice(api: WifiApi, settings: ServerSettings, token: String, fixture: JSONObject) {
    val office = ServerFlowTest.Office(settings.origin)
    office.request("/auth/login", JSONObject().put("organizationId", settings.organizationId)
        .put("login", fixture.getString("login")).put("password", fixture.getString("chiefPassword")))
    val path = "/sync/private-backups/" + fixture.getString("saved")
    api.request(settings.origin, path, token = token)
    office.request("/devices/${settings.deviceId}/decision", JSONObject().put("status", "revoked")
        .put("reason", "T16 permanent loss, possible unsynced data, reconciliation open"))
    denied(401) { api.request(settings.origin, path, token = token) }
    denied(403) { api.request(settings.origin, "/devices/${settings.deviceId}/challenge", "POST") }
}

internal suspend fun restoreInbound(api: WifiApi, settings: ServerSettings, token: String, other: String,
    sync: DraftSync, fixture: JSONObject,
) {
    val saved = fixture.getString("saved")
    val missing = fixture.getString("missing")
    val author = checkNotNull(sync.savedPermit()).author
    assertEquals(fixture.getString("author"), author)
    assertTrue(settings.deviceId != fixture.getString("source"))
    denied(404) { api.request(settings.origin, "/sync/private-backups/$saved", token = other) }
    denied(404) { api.request(settings.origin, "/sync/private-backups/$missing", token = token) }
    val store = sync.store(author)
    val backup = PrivateBackup(api, settings, token)
    assertNull(store.use { it.drafts().original(saved) })
    assertEquals(RestoreResult(added = 1), backup.restore(store))
    val original = store.use { db ->
        val outbox = checkNotNull(db.drafts().outbox(saved))
        assertEquals("pending", outbox.processing)
        assertTrue(!outbox.restoreTicket.isNullOrBlank())
        db.drafts().pending(2).single()
    }
    assertEquals(saved, original.eventId)
    assertEquals(fixture.getString("digest"), sourceChecksum(original.original))
    val event = JSONObject(original.original)
    assertEquals(author, event.getString("authorId"))
    assertEquals(fixture.getString("source"), event.getString("deviceId"))
    sync.push(store) {}
    assertEquals(RestoreResult(), backup.restore(store))
    store.use { db ->
        val dao = db.drafts()
        assertEquals(original.original, dao.original(saved)?.original)
        assertNull(dao.original(missing))
        assertNull(dao.outbox(missing))
        val row = checkNotNull(dao.outbox(saved))
        assertEquals("received", row.delivery)
        assertEquals("conflict", row.processing)
        assertEquals("device_not_approved", row.reasonCode)
    }
}
