package ru.productionmf.v2

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import kotlinx.coroutines.Dispatchers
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
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.Closeable
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.util.concurrent.TimeUnit

class WifiUnavailable : IOException("Подключитесь к доступной сети Wi-Fi")
class ApiRejected(val status: Int, val code: String, message: String) : IOException(message)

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

// ConnectivityManager also reports signal and validation changes on the same connection.
// Only changes that affect our routing policy should invalidate an open command.
internal class CapabilityFilter {
    private data class Policy(val allowedWifi: Boolean, val vpn: Boolean)
    private val last = mutableMapOf<Long, Policy>()

    fun changed(handle: Long, allowedWifi: Boolean, vpn: Boolean): Boolean {
        val policy = Policy(allowedWifi, vpn)
        return last.put(handle, policy) != policy
    }

    fun lost(handle: Long) { last.remove(handle) }
    fun reset() { last.clear() }
}

class WifiApi(context: Context) : Closeable {
    private val connectivity = context.getSystemService(ConnectivityManager::class.java)
    private val lock = Any()
    private val calls = mutableMapOf<Call, Network>()
    private val networkRevision = MutableStateFlow(0L)
    internal val networkChanges = networkRevision.asStateFlow()
    private val baseClient = OkHttpClient.Builder()
        .proxy(Proxy.NO_PROXY)
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .callTimeout(15, TimeUnit.SECONDS)
        .build()
    private val wifiCallback = PolicyCallback(defaultRoute = false)
    private val defaultCallback = PolicyCallback(defaultRoute = true)

    private inner class PolicyCallback(private val defaultRoute: Boolean) : ConnectivityManager.NetworkCallback() {
        private val filter = CapabilityFilter()

        override fun onAvailable(network: Network) {
            // A new default can replace the old one without an onLost callback.
            // API 26+ follows onAvailable with the initial capabilities.
            if (defaultRoute) filter.reset()
        }

        override fun onLost(network: Network) {
            filter.lost(network.networkHandle)
            networkRevision.update { it + 1 }
            if (!defaultRoute) cancelBoundCalls(network)
        }

        override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
            val allowed = isWifi(capabilities)
            val vpn = capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
            if (filter.changed(network.networkHandle, allowed, vpn)) networkRevision.update { it + 1 }
            if (!defaultRoute && !allowed) cancelBoundCalls(network)
            if (defaultRoute && vpn) synchronized(lock) { calls.keys.forEach(Call::cancel) }
        }

        private fun cancelBoundCalls(network: Network) = synchronized(lock) {
            calls.filterValues { it == network }.keys.forEach(Call::cancel)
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
    ): JSONObject = send(origin, path, method, body, token, idempotencyKey, rawBody, restoredProof, queueRevision) { raw, _ -> JSONObject(raw) }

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
        decode: (String, String?) -> T,
    ): T = withContext(Dispatchers.IO) {
        val network = selectWifi()
        val pool = ConnectionPool(0, 1, TimeUnit.SECONDS)
        val client = baseClient.newBuilder()
            .connectionPool(pool)
            .socketFactory(network.socketFactory)
            .dns(object : Dns {
                override fun lookup(hostname: String): List<InetAddress> = network.getAllByName(hostname).toList()
            })
            .build()
        val request = Request.Builder().url(serverOrigin(origin) + "/api/v1" + path)
            .header("X-MF-Draft-Plan", orderDraftEnvelope.toString())
        if (token != null) request.header("Authorization", "Bearer $token")
        if (idempotencyKey != null) request.header("Idempotency-Key", idempotencyKey)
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
                        error?.optString("message").orEmpty().ifBlank { "Сервер отклонил запрос" })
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

    override fun close() {
        connectivity.unregisterNetworkCallback(wifiCallback)
        connectivity.unregisterNetworkCallback(defaultCallback)
        synchronized(lock) { calls.keys.forEach(Call::cancel) }
    }
}
