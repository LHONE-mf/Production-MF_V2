package ru.productionmf.v2

import android.app.Application
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.ParcelFileDescriptor
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeNotNull
import org.junit.Test
import org.junit.runner.RunWith
import java.net.URI
import java.util.UUID
import javax.net.ssl.HttpsURLConnection

@RunWith(AndroidJUnit4::class)
class ServerFlowTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val application = instrumentation.targetContext.applicationContext as Application

    @Test fun enrollSignInAndRecoverOfflineDraftOnTestServer() = runBlocking {
        val asset = "mf-c14-server.json"
        val assets = instrumentation.context.assets
        val fixture = assets.list("")?.find { it == asset }
        assumeNotNull(fixture) // Ordinary connected tests have no server fixture.
        val settings = JSONObject(assets.open(asset).bufferedReader().use { it.readText() })
        val origin = settings.getString("origin")
        val organizationId = settings.getString("organizationId")
        val login = settings.getString("login")
        val newPassword = UUID.randomUUID().toString()
        val store = ViewModelStore()
        val factory = ViewModelProvider.AndroidViewModelFactory.getInstance(application)
        suspend fun createModel() = withContext(Dispatchers.Main) { ViewModelProvider(store, factory)[FoundationModel::class.java] }
        var model = createModel()
        suspend fun awaitState(ready: (UiState) -> Boolean): UiState {
            val state = withTimeout(90_000) { model.state.first { !it.busy && (it.error != null || ready(it)) } }
            assertNull(state.error)
            return state
        }
        suspend fun act(action: FoundationModel.() -> Unit) = withContext(Dispatchers.Main) { action(model) }

        try {
            awaitWifi(true)
            awaitState { it.page == Page.Setup }
            act { configure(origin, "test", organizationId) }
            val deviceId = checkNotNull(awaitState { it.page == Page.Device }.settings).deviceId
            act { registerOrCheck() }
            awaitState { it.status == "pending" }

            val office = Office(origin)
            val temporary = office.request("/auth/login", JSONObject().put("organizationId", organizationId)
                .put("login", login).put("password", settings.getString("temporaryPassword")))
            assertEquals("password_change_required", temporary.getString("status"))
            val active = office.request("/auth/password", JSONObject().put("newPassword", newPassword))
            assertEquals("active", active.getString("status"))
            office.request("/devices/$deviceId/decision", JSONObject().put("status", "approved").put("reason", "Android CI"))

            act { registerOrCheck() }
            awaitState { it.page == Page.Login }
            act { login(login, newPassword) }
            assertEquals(emptyList<CatalogItem>(), awaitState { it.page == Page.Home && it.draftAccess && it.catalog != null }.catalog?.items)
            act { openProfile() }
            assertEquals("chief", awaitState { it.page == Page.Profile }.profile?.role)
            act { openHome(); openDrafts() }
            awaitState { it.page == Page.Drafts }

            switchWifi(false)
            awaitWifi(false)
            val proposed = CatalogItem(UUID.randomUUID().toString(), "ANDROID-CI-PRIVATE", "Пробная позиция", "finished", "шт.")
            act { saveDraft(null, null, DraftSpec("Android CI offline draft", "", proposedItems = listOf(proposed))) {} }
            val draft = awaitState { it.drafts.size == 1 }.drafts.single()
            val original = checkNotNull(draft.outbox)
            assertTrue(original.delivery in setOf("local", "queued"))
            assertEquals("pending", original.processing)

            withContext(Dispatchers.Main) { store.clear() }
            model = createModel()
            val reopened = awaitState { it.page == Page.Home && it.drafts.size == 1 }.drafts.single()
            assertEquals(draft.version, reopened.version)
            assertEquals(original.eventId, reopened.outbox?.eventId)

            switchWifi(true)
            awaitWifi(true)
            awaitState { it.drafts.singleOrNull()?.status == "Подтверждено сервером" }
            val server = office.request("/production-orders/drafts/${draft.version.id}")
            assertEquals(1, server.getInt("revision"))
            assertEquals(draft.version.spec.title, server.getJSONObject("spec").getString("title"))
            assertEquals(proposed, CatalogItem.from(server.getJSONObject("spec").getJSONArray("proposedItems").getJSONObject(0)))
            assertEquals(0, office.request("/items").getJSONArray("items").length())

            awaitState { it.techCards != null }
            act { openTechCards() }
            awaitState { it.page == Page.TechCards }
            val cardId = UUID.randomUUID().toString()
            val requirements = JSONObject()
                .put("applicability", JSONObject().put("product", "Синтетический объект")
                    .put("format", "Условный").put("resultKind", "intermediate"))
                .put("operations", JSONArray(listOf(JSONObject().put("stage", "Учёт результата")
                    .put("critical", true).put("requirements", "Фиксировать пробное значение"))))
            act { writeTechCard(techCardsPath, JSONObject().put("cardId", cardId).put("code", "ANDROID-CI-CARD")
                .put("reason", "Проверка Android").put("requirements", requirements), UUID.randomUUID().toString()) {} }
            val version = checkNotNull(awaitState { it.techCards?.cards?.size == 1 }.techCards).cards.single()
                .getString("headVersionId")
            val decisionPath = "$techCardsPath/$cardId/versions/$version/decision"
            act { writeTechCard(decisionPath, JSONObject().put("action", "publish").put("reason", "Проверка утверждения"),
                UUID.randomUUID().toString()) {} }
            awaitState { it.techCards?.cards?.singleOrNull()?.optString("defaultPublishedVersionId") == version }
            act { writeTechCard(decisionPath, JSONObject().put("action", "withdraw").put("severity", "critical")
                .put("reason", "Проверка отзыва"), UUID.randomUUID().toString()) {} }
            val withdrawn = awaitState {
                it.techCards?.cards?.singleOrNull()?.getJSONArray("versions")?.getJSONObject(0)?.getString("status") == "withdrawn"
            }
            assertTrue(checkNotNull(withdrawn.techCards).cards.single().isNull("defaultPublishedVersionId"))
        } finally {
            withContext(Dispatchers.Main) { store.clear() }
            switchWifi(true)
        }
    }

    private fun switchWifi(enabled: Boolean) {
        val action = if (enabled) "enable" else "disable"
        val command = instrumentation.uiAutomation.executeShellCommand("svc wifi $action")
        ParcelFileDescriptor.AutoCloseInputStream(command).use { it.readBytes() }
    }

    @Suppress("DEPRECATION")
    private suspend fun awaitWifi(enabled: Boolean) = withTimeout(30_000) {
        val connectivity = application.getSystemService(ConnectivityManager::class.java)
        while (connectivity.allNetworks.any {
                connectivity.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
            } != enabled) delay(250)
    }

    private class Office(private val origin: String) {
        private var cookie: String? = null
        private var csrf: String? = null

        suspend fun request(path: String, body: JSONObject? = null) = withContext(Dispatchers.IO) {
            val connection = URI("$origin/api/v1$path").toURL().openConnection() as HttpsURLConnection
            try {
                connection.connectTimeout = 5_000
                connection.readTimeout = 5_000
                connection.instanceFollowRedirects = false
                connection.setRequestProperty("Origin", origin)
                cookie?.let { connection.setRequestProperty("Cookie", it) }
                csrf?.let { connection.setRequestProperty("X-CSRF-Token", it) }
                if (body != null) {
                    connection.requestMethod = "POST"
                    connection.setRequestProperty("Content-Type", "application/json")
                    connection.setRequestProperty("Idempotency-Key", UUID.randomUUID().toString())
                    connection.doOutput = true
                    connection.outputStream.use { it.write(body.toString().toByteArray()) }
                }
                assertEquals("Request $path", 200, connection.responseCode)
                connection.getHeaderField("Set-Cookie")?.let { cookie = it.substringBefore(';') }
                JSONObject(connection.inputStream.bufferedReader().use { it.readText() }).also { response ->
                    if (response.has("csrfToken")) csrf = response.getString("csrfToken")
                }
            } finally {
                connection.disconnect()
            }
        }
    }
}
