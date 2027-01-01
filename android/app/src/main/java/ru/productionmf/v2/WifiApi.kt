package ru.productionmf.v2

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.ConnectionPool
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.Closeable
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.util.concurrent.TimeUnit

class WifiUnavailable : IOException("Подключитесь к доступной сети Wi-Fi")
class ApiRejected(val status: Int, val code: String, message: String, val conflict: JSONObject? = null) : IOException(message)

// Only fixed status codes and source locations. Messages can include URLs or server data.
internal fun syncFailureStatus(error: Exception): String {
    val http = if (error is ApiRejected) {
        val code = when (error.code) {
            "permission_denied", "invalid_offline_proof", "rate_limited", "snapshot_required",
            "device_not_approved", "password_change_required", "incompatible_version" -> error.code
            else -> "other"
        }
        " http=${error.status} code=$code"
    } else ""
    val frame = error.stackTrace.firstOrNull { it.className.startsWith("ru.productionmf.v2.") }
    return "type=${error.javaClass.simpleName} cause=${error.cause?.javaClass?.simpleName}$http" +
        " at=${frame?.fileName}:${frame?.lineNumber}"
}

internal fun serverOrigin(input: String): String {
    val url = input.trim().toHttpUrlOrNull()
    require(url != null && url.isHttps && url.username.isEmpty() && url.password.isEmpty() &&
        url.encodedPath == "/" && url.query == null && url.fragment == null) {
        "Укажите HTTPS-адрес сервера без пути"
    }
    return url.toString().removeSuffix("/")
}

internal fun wifiAllowed(wifi: Boolean, cellular: Boolean, vpn: Boolean, notVpn: Boolean) =
    wifi && !cellular && !vpn && notVpn

// Android also reports capability updates for signal strength on the same route.
internal class NetworkRoutes {
    private val wifi = mutableSetOf<Long>()
    private data class Default(val handle: Long, val wifi: Boolean, val vpn: Boolean)
    private var current: Default? = null
    private val revision = MutableStateFlow(0L)
    val changes = revision.asStateFlow()

    @Synchronized fun wifiReady(handle: Long) {
        if (wifi.add(handle)) revision.update { it + 1 }
    }

    @Synchronized fun wifiLost(handle: Long) {
        if (wifi.remove(handle)) revision.update { it + 1 }
    }

    @Synchronized fun defaultChanged(handle: Long, wifi: Boolean, vpn: Boolean) {
        val route = Default(handle, wifi, vpn)
        if (current != route) {
            current = route
            revision.update { it + 1 }
        }
    }

    @Synchronized fun defaultLost() {
        if (current == null) return
        current = null
        revision.update { it + 1 }
    }
}

internal enum class SyncSignal { Connected, Critical, Receipt }

class WifiApi(context: Context) : Closeable {
    private val connectivity = context.getSystemService(ConnectivityManager::class.java)
    private val lock = Any()
    private val calls = mutableMapOf<Call, Network>()
    private val sockets = mutableMapOf<WebSocket, Network>()
    private var closed = false
    private val routes = NetworkRoutes()
    internal val networkChanges = routes.changes
    private val baseClient = OkHttpClient.Builder()
        .proxy(Proxy.NO_PROXY)
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .callTimeout(15, TimeUnit.SECONDS)
        .build()
    private val wifiCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) { routes.wifiReady(network.networkHandle) }

        override fun onLost(network: Network) = synchronized(lock) {
            routes.wifiLost(network.networkHandle)
            sockets.filterValues { it == network }.keys.forEach(WebSocket::cancel)
            calls.filterValues { it == network }.keys.forEach(Call::cancel)
        }

        override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
            if (!isWifi(capabilities)) onLost(network)
            else routes.wifiReady(network.networkHandle)
        }
    }
    private val defaultCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onLost(network: Network) { routes.defaultLost() }

        override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
            val vpn = capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
            routes.defaultChanged(network.networkHandle, isWifi(capabilities), vpn)
            if (vpn) {
                cancelConnections()
            }
        }
    }

    init {
        connectivity.registerNetworkCallback(
            NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build(),
            wifiCallback,
        )
        connectivity.registerDefaultNetworkCallback(defaultCallback)
    }

    private fun isWifi(capabilities: NetworkCapabilities?) = capabilities != null && wifiAllowed(
        capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI),
        capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR),
        capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN),
        capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN),
    )

    private fun defaultIsVpn() = connectivity.activeNetwork?.let(connectivity::getNetworkCapabilities)
        ?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true

    // A local Wi-Fi network can reach the server while Android chooses cellular as its default.
    @Suppress("DEPRECATION")
    private fun selectWifi(): Network {
        if (defaultIsVpn()) throw WifiUnavailable()
        val active = connectivity.activeNetwork
        if (active != null && isWifi(connectivity.getNetworkCapabilities(active))) return active
        return connectivity.allNetworks.singleOrNull { isWifi(connectivity.getNetworkCapabilities(it)) }
            ?: throw WifiUnavailable()
    }

    private fun wifiClient(network: Network, pool: ConnectionPool) = baseClient.newBuilder()
            .connectionPool(pool)
            .socketFactory(network.socketFactory)
            .dns(object : Dns {
                override fun lookup(hostname: String): List<InetAddress> = network.getAllByName(hostname).toList()
            })
            .build()

    internal fun signals(settings: ServerSettings, token: String) = callbackFlow<SyncSignal> {
        confirm(settings)
        val network = selectWifi()
        val pool = ConnectionPool(0, 1, TimeUnit.SECONDS)
        val client = wifiClient(network, pool).newBuilder().pingInterval(30, TimeUnit.SECONDS).build()
        val request = Request.Builder().url(serverOrigin(settings.origin) + "/api/v1/sync/signals")
            .header("Authorization", "Bearer $token").build()
        fun allowed() = isWifi(connectivity.getNetworkCapabilities(network)) && !defaultIsVpn()
        val listener = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (allowed()) trySend(SyncSignal.Connected) else channel.close()
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                when (text.takeIf { allowed() }) {
                    "critical" -> trySend(SyncSignal.Critical)
                    "receipt" -> trySend(SyncSignal.Receipt)
                    else -> channel.close()
                }
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { channel.close() }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { channel.close() }
        }
        val socket = synchronized(lock) {
            if (closed || !allowed()) throw WifiUnavailable()
            client.newWebSocket(request, listener).also { sockets[it] = network }
        }
        awaitClose {
            synchronized(lock) { sockets.remove(socket) }
            socket.cancel()
            pool.evictAll()
        }
    }.conflate()

    suspend fun request(
        origin: String,
        path: String,
        method: String = "GET",
        body: JSONObject? = null,
        token: String? = null,
        idempotencyKey: String? = null,
        rawBody: String? = null,
        restoredProof: String? = null,
        queueRevision: String? = null,
        uploadRevision: Long? = null,
    ): JSONObject = send(origin, path, method, body, token, idempotencyKey, rawBody, restoredProof, queueRevision, uploadRevision) { raw, _ -> JSONObject(raw) }

    internal suspend fun readArray(origin: String, path: String, token: String): JSONArray =
        send(origin, path, "GET", null, token, null, null, null, null) { raw, _ -> JSONArray(raw) }

    internal suspend fun readQueue(origin: String, workshop: String, token: String): Pair<JSONArray, String?> =
        send(origin, "/operations?workshopId=$workshop", "GET", null, token, null, null, null, null) { raw, revision ->
            JSONArray(raw) to revision
        }

    private suspend fun <T> send(
        origin: String,
        path: String,
        method: String,
        body: JSONObject?,
        token: String?,
        idempotencyKey: String?,
        rawBody: String?,
        restoredProof: String?,
        queueRevision: String?,
        uploadRevision: Long? = null,
        decode: (String, String?) -> T,
    ): T = withContext(Dispatchers.IO) {
        val network = selectWifi()
        val pool = ConnectionPool(0, 1, TimeUnit.SECONDS)
        val client = wifiClient(network, pool)
        val request = Request.Builder().url(serverOrigin(origin) + "/api/v1" + path)
            .header("X-MF-Draft-Plan", orderDraftEnvelope.toString())
        if (token != null) request.header("Authorization", "Bearer $token")
        if (idempotencyKey != null) request.header("Idempotency-Key", idempotencyKey)
        if (uploadRevision != null) request.header("X-MF-Upload-Revision", uploadRevision.toString())
        if (queueRevision != null) request.header("X-Queue-Revision", queueRevision)
        if (restoredProof != null) request.header("X-Restored-Device-Proof", restoredProof)
        if (method != "GET") {
            request.method(method, (rawBody ?: body?.toString() ?: "{}").toRequestBody("application/json".toMediaType()))
        }
        val call = client.newCall(request.build())
        synchronized(lock) {
            if (!isWifi(connectivity.getNetworkCapabilities(network)) || defaultIsVpn()) throw WifiUnavailable()
            calls[call] = network
        }
        try {
            call.execute().use { response ->
                val raw = response.body?.string().orEmpty()
                if (!isWifi(connectivity.getNetworkCapabilities(network)) || defaultIsVpn()) throw WifiUnavailable()
                if (!response.isSuccessful) {
                    val error = runCatching { JSONObject(raw) }.getOrNull()
                    throw ApiRejected(response.code, error?.optString("code").orEmpty(),
                        error?.optString("message").orEmpty().ifBlank { "Сервер отклонил запрос" },
                        error?.takeIf { it.optString("code") == "late_mixing_submission" })
                }
                decode(if (response.code == 204) "{}" else raw, response.header("X-Queue-Revision"))
            }
        } catch (error: IOException) {
            if (!isWifi(connectivity.getNetworkCapabilities(network)) || defaultIsVpn()) throw WifiUnavailable()
            throw error
        } finally {
            synchronized(lock) { calls.remove(call) }
            pool.evictAll()
        }
    }

    private fun cancelConnections() = synchronized(lock) {
        calls.keys.forEach(Call::cancel)
        sockets.keys.forEach(WebSocket::cancel)
    }

    override fun close() {
        synchronized(lock) { closed = true }
        connectivity.unregisterNetworkCallback(wifiCallback)
        connectivity.unregisterNetworkCallback(defaultCallback)
        cancelConnections()
    }
}
