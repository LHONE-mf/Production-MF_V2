package ru.productionmf.v2

import android.app.Application
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.compose.viewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.IOException
import java.util.UUID
import javax.net.ssl.SSLException

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent { MaterialTheme(colorScheme = lightColorScheme(primary = Color(0xFF154B8F))) { FoundationApp() } }
    }
}

private val roleLabels = mapOf(
    "chief" to "Начальник производства", "technologist" to "Технолог", "supervisor" to "Мастер",
    "operator" to "Оператор", "warehouse" to "Кладовщик", "qa" to "ОТК",
)
private val uuidPattern = Regex("[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}")

enum class Page { Loading, Setup, Device, Login, Password, Home, Profile }
data class Profile(val name: String, val role: String, val workshops: List<String>)
data class UiState(
    val page: Page = Page.Loading, val settings: ServerSettings? = null, val profile: Profile? = null,
    val status: String? = null, val busy: Boolean = false, val error: String? = null,
)

class FoundationModel(application: Application) : AndroidViewModel(application) {
    private val wifi = WifiApi(application)
    private val vault = Vault(application)
    private val ui = MutableStateFlow(UiState())
    val state = ui.asStateFlow()
    private var token: String? = null

    init {
        runAction { restore() }
    }

    fun reload() = runAction { restore() }

    private suspend fun restore() {
        withContext(Dispatchers.IO) {
            vault.pendingIds().forEach { LogoutWorker.enqueue(getApplication(), it) }
            ui.update { it.copy(settings = vault.settings(), page = Page.Setup) }
            token = vault.session()
        }
        val settings = ui.value.settings ?: return
        ui.update { it.copy(page = if (token == null) Page.Device else Page.Home) }
        if (token != null) {
            try {
                refreshProfile(settings)
            } catch (error: ApiRejected) {
                if (error.code == "password_change_required") ui.update { it.copy(page = Page.Password) }
                else throw error
            }
        }
    }

    fun configure(input: String, environment: String, organizationId: String) = runAction {
        val origin = serverOrigin(input)
        val org = organizationId.trim().lowercase()
        require(uuidPattern.matches(org)) { "Укажите UUID организации" }
        val response = wifi.request(origin, "/environment")
        require(response.getString("environment") == environment) { "Адрес относится к другой серверной среде" }
        val instanceId = response.getString("instanceId")
        require(uuidPattern.matches(instanceId)) { "Сервер не предоставил идентификатор среды" }
        val settings = withContext(Dispatchers.IO) {
            ServerSettings(origin, environment, instanceId, org, vault.deviceId(instanceId, org))
                .also(vault::saveSettings)
        }
        ui.update { it.copy(settings = settings, page = Page.Device, status = null) }
    }

    fun openSettings() {
        if (token == null && !ui.value.busy) ui.update { it.copy(page = Page.Setup, error = null) }
    }

    fun registerOrCheck() = runAction {
        val settings = checkNotNull(ui.value.settings)
        wifi.confirm(settings)
        val key = withContext(Dispatchers.IO) { DeviceIdentity.publicKey(settings.deviceId) }
        val result = wifi.request(settings.origin, "/devices", "POST", JSONObject()
            .put("deviceId", settings.deviceId).put("organizationId", settings.organizationId).put("publicKey", key),
            idempotencyKey = UUID.randomUUID().toString(),
        )
        val status = result.getString("status")
        ui.update { it.copy(page = if (status == "approved") Page.Login else Page.Device, status = status) }
    }

    fun login(login: String, password: String) = runAction {
        require(login.isNotBlank() && password.isNotEmpty()) { "Укажите логин и пароль" }
        val settings = checkNotNull(ui.value.settings)
        wifi.confirm(settings)
        val challenge = wifi.request(settings.origin, "/devices/${settings.deviceId}/challenge", "POST")
        val signature = withContext(Dispatchers.IO) { DeviceIdentity.sign(settings.deviceId, challenge.getString("nonce")) }
        val result = wifi.request(settings.origin, "/auth/login", "POST", JSONObject()
            .put("organizationId", settings.organizationId).put("login", login.trim()).put("password", password)
            .put("deviceId", settings.deviceId).put("challengeId", challenge.getString("challengeId"))
            .put("deviceSignature", signature),
        )
        acceptSession(settings, result)
    }

    fun changePassword(password: String, confirmation: String) = runAction {
        require(password.codePointCount(0, password.length) in 12..128) { "Введите от 12 до 128 символов" }
        require(password == confirmation) { "Пароли не совпадают" }
        val settings = checkNotNull(ui.value.settings)
        wifi.confirm(settings)
        val result = wifi.request(settings.origin, "/auth/password", "POST",
            JSONObject().put("newPassword", password), checkNotNull(token))
        acceptSession(settings, result)
    }

    private suspend fun acceptSession(settings: ServerSettings, response: JSONObject) {
        val secret = response.getString("sessionToken")
        withContext(Dispatchers.IO) { vault.saveSession(secret) }
        token = secret
        if (response.getString("status") == "password_change_required") {
            ui.update { it.copy(page = Page.Password, profile = null) }
        } else {
            ui.update { it.copy(page = Page.Home, profile = null) }
            refreshProfile(settings)
        }
    }

    fun openProfile() {
        if (!ui.value.busy && token != null) {
            ui.update { it.copy(page = Page.Profile) }
            refresh()
        }
    }

    fun openHome() {
        if (!ui.value.busy && token != null) ui.update { it.copy(page = Page.Home) }
    }

    fun refresh() {
        if ((ui.value.page == Page.Home || ui.value.page == Page.Profile) && token != null) runAction {
            refreshProfile(checkNotNull(ui.value.settings))
        }
    }

    private suspend fun refreshProfile(settings: ServerSettings) {
        ui.update { it.copy(profile = null) }
        wifi.confirm(settings)
        val profile = wifi.request(settings.origin, "/me", token = checkNotNull(token))
        val employee = profile.getJSONObject("employee")
        val workshops = profile.getJSONArray("workshops")
        val view = Profile(employee.getString("name"), employee.getString("role"),
            List(workshops.length()) { index -> workshops.getJSONObject(index).getString("code") })
        withContext(Dispatchers.IO) {
            storeProfile(getApplication(), vault, settings, employee.getString("employeeId"), profile)
        }
        ui.update { it.copy(profile = view) }
    }

    fun logout() = runAction {
        val settings = checkNotNull(ui.value.settings)
        val secret = checkNotNull(token)
        val id = withContext(Dispatchers.IO) { vault.queueLogout(settings, secret) }
        token = null
        ui.update { it.copy(page = Page.Login, profile = null) }
        try {
            wifi.revoke(settings, secret)
            withContext(Dispatchers.IO) { vault.finishLogout(id) }
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            LogoutWorker.enqueue(getApplication(), id)
        }
    }

    private fun runAction(block: suspend () -> Unit) {
        if (ui.value.busy) return
        ui.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            try {
                block()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (error is ApiRejected && (
                    (token != null && (error.status == 401 || error.status == 403)) || error.code == "device_not_approved"
                )) {
                    token = null
                    ui.update { it.copy(page = Page.Device, status = null, profile = null) }
                    withContext(Dispatchers.IO) { runCatching { vault.clearSession() } }
                }
                val message = when (error) {
                    is SSLException -> "Не удалось подтвердить подлинность HTTPS-сервера"
                    is WifiUnavailable, is ApiRejected, is IllegalArgumentException -> error.message
                    is IOException -> "Сервер недоступен по Wi-Fi"
                    else -> "Не удалось завершить действие. Проверьте подключение и защищённое хранилище."
                }
                ui.update { it.copy(error = message) }
            } finally {
                ui.update { it.copy(busy = false) }
            }
        }
    }

    override fun onCleared() = wifi.close()
}

@Composable
private fun FoundationApp(model: FoundationModel = viewModel()) {
    val ui by model.state.collectAsStateWithLifecycle()
    LifecycleResumeEffect(model) {
        model.refresh()
        onPauseOrDispose { }
    }
    Scaffold { padding ->
        Column(Modifier.fillMaxSize().padding(padding).imePadding().verticalScroll(rememberScrollState()).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Text("Production MF V2", style = MaterialTheme.typography.headlineSmall)
            ui.settings?.let { settings ->
                Text("${if (settings.environment == "test") "Test" else "Production"} · ${settings.origin}",
                    color = MaterialTheme.colorScheme.primary)
            }
            HorizontalDivider()
            ui.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            if (ui.busy) Text("Подключение…")
            when (ui.page) {
                Page.Loading -> if (!ui.busy) Button(onClick = model::reload) { Text("Повторить") }
                Page.Setup -> Setup(ui.settings, ui.busy, model::configure)
                Page.Device -> {
                    Text("Регистрация устройства", style = MaterialTheme.typography.titleLarge)
                    ui.settings?.let { SelectionContainer { Text(it.deviceId) } }
                    when (ui.status) {
                        "pending" -> Text("Передайте этот идентификатор начальнику производства для одобрения.")
                        "revoked" -> Text("Доступ отозван. Обратитесь к начальнику для повторного одобрения.")
                    }
                    Button(enabled = !ui.busy, onClick = model::registerOrCheck) {
                        Text(if (ui.status == null) "Зарегистрировать устройство" else "Проверить одобрение")
                    }
                    TextButton(enabled = !ui.busy, onClick = model::openSettings) { Text("Сменить сервер") }
                }
                Page.Login -> Login(ui.busy, model::login, model::openSettings)
                Page.Password -> ChangePassword(ui.busy, model::changePassword, model::logout)
                Page.Home -> {
                    Text("Главный экран", style = MaterialTheme.typography.titleLarge)
                    ui.profile?.let { Text(it.name) }
                    Button(enabled = !ui.busy, onClick = model::openProfile) { Text("Профиль") }
                    OutlinedButton(enabled = !ui.busy, onClick = model::logout) { Text("Выйти") }
                }
                Page.Profile -> {
                    Text("Профиль", style = MaterialTheme.typography.titleLarge)
                    ui.profile?.let { profile ->
                        Text(profile.name, style = MaterialTheme.typography.titleMedium)
                        Text(roleLabels[profile.role] ?: profile.role)
                        Text(if (profile.workshops.isEmpty()) "Участки не назначены" else "Участки · ${profile.workshops.joinToString(", ")}")
                    }
                    Button(enabled = !ui.busy, onClick = model::refresh) { Text("Обновить профиль") }
                    OutlinedButton(enabled = !ui.busy, onClick = model::openHome) { Text("На главный экран") }
                }
            }
        }
    }
}

@Composable
private fun Setup(settings: ServerSettings?, busy: Boolean, connect: (String, String, String) -> Unit) {
    var origin by remember { mutableStateOf(settings?.origin.orEmpty()) }
    var organization by remember { mutableStateOf(settings?.organizationId.orEmpty()) }
    var environment by remember { mutableStateOf(settings?.environment ?: "test") }
    Text("Подключение к серверу", style = MaterialTheme.typography.titleLarge)
    OutlinedTextField(origin, { origin = it }, enabled = !busy, singleLine = true,
        label = { Text("HTTPS-адрес") }, modifier = Modifier.fillMaxWidth(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri))
    OutlinedTextField(organization, { organization = it }, enabled = !busy, singleLine = true,
        label = { Text("UUID организации") }, modifier = Modifier.fillMaxWidth())
    Text(if (environment == "test") "Текущий выбор · Test" else "Текущий выбор · Production")
    OutlinedButton(enabled = !busy, onClick = { environment = if (environment == "test") "production" else "test" }) {
        Text(if (environment == "test") "Выбрать Production" else "Выбрать Test")
    }
    Button(enabled = !busy, onClick = { connect(origin, environment, organization) }) { Text("Подключиться") }
}

@Composable
private fun Login(busy: Boolean, signIn: (String, String) -> Unit, settings: () -> Unit) {
    var login by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    Text("Вход сотрудника", style = MaterialTheme.typography.titleLarge)
    OutlinedTextField(login, { login = it }, enabled = !busy, singleLine = true,
        label = { Text("Логин") }, modifier = Modifier.fillMaxWidth())
    PasswordField(password, { password = it }, "Пароль", busy)
    Button(enabled = !busy, onClick = { signIn(login, password); password = "" }) { Text("Войти") }
    TextButton(enabled = !busy, onClick = settings) { Text("Сменить сервер") }
}

@Composable
private fun ChangePassword(busy: Boolean, change: (String, String) -> Unit, logout: () -> Unit) {
    var password by remember { mutableStateOf("") }
    var confirmation by remember { mutableStateOf("") }
    Text("Установите личный пароль", style = MaterialTheme.typography.titleLarge)
    Text("От 12 до 128 символов")
    PasswordField(password, { password = it }, "Новый пароль", busy)
    PasswordField(confirmation, { confirmation = it }, "Повторите пароль", busy)
    Button(enabled = !busy, onClick = {
        change(password, confirmation)
        password = ""
        confirmation = ""
    }) { Text("Сохранить пароль") }
    OutlinedButton(enabled = !busy, onClick = logout) { Text("Выйти") }
}

@Composable
private fun PasswordField(value: String, change: (String) -> Unit, label: String, busy: Boolean) {
    OutlinedTextField(value, change, enabled = !busy, singleLine = true,
        label = { Text(label) }, modifier = Modifier.fillMaxWidth(),
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
}
