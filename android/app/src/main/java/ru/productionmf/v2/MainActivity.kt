package ru.productionmf.v2

import android.app.Application
import android.os.Bundle
import android.os.SystemClock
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
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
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
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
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

enum class Page { Loading, Setup, Device, Login, Password, Home, Profile, Drafts, Catalog, Inventory, TechCards, Density, ProductionQuality, IncomingQuality, Orders, WorkshopQueue, TransferReceipts }
data class UiState(
    val page: Page = Page.Loading, val settings: ServerSettings? = null, val profile: Profile? = null,
    val status: String? = null, val busy: Boolean = false, val error: String? = null,
    val drafts: List<DraftView> = emptyList(), val draftAccess: Boolean = false,
    val syncError: String? = null, val otherPending: Int = 0, val recoveryNotice: String? = null,
    val catalog: CatalogSnapshot? = null,
    val inventoryPending: Boolean = false, val inventory: InventorySnapshot? = null, val pendingInbound: List<PendingInbound> = emptyList(),
    val inboundAccess: Boolean = false,
    val techCards: TechCardsSnapshot? = null,
    val transferStatuses: List<TransferStatus> = emptyList(), val receiptNetwork: Long? = null,
)

class FoundationModel internal constructor(
    application: Application, private val pollMillis: Long,
    private val syncTrace: ((String) -> Unit)? = null,
    private val signals: (WifiApi, ServerSettings, String) -> kotlinx.coroutines.flow.Flow<SyncSignal>,
) : AndroidViewModel(application) {
    constructor(application: Application) : this(application, 15_000, signals = WifiApi::signals)

    private val wifi = WifiApi(application)
    private val vault = Vault(application)
    private val ui = MutableStateFlow(UiState())
    val state = ui.asStateFlow()
    private val session = FoundationSession(application, wifi, vault)
    private val token get() = session.token
    private val permit get() = session.permit
    private var syncJob: Job? = null
    private var signalsJob: Job? = null
    private var syncPending = false
    private var nextSync = 0L
    private var backoff = 5_000L
    private var reconnect = false

    init {
        runAction { restore() }
        viewModelScope.launch {
            wifi.networkChanges.drop(1).collect {
                if (canReadWorkshopQueue(ui.value.profile?.role)) syncPending = true
            }
        }
        viewModelScope.launch {
            while (isActive) {
                delay(1_000)
                checkPermitClock()
                if (!ui.value.busy && (syncPending || SystemClock.elapsedRealtime() >= nextSync)) startSync()
            }
        }
    }

    fun reload() = runAction { restore() }

    private suspend fun restore() {
        syncJob?.cancelAndJoin()
        stopSignals()
        val previous = token
        val settings = session.restore()
        val secret = token
        if (previous != secret) hideLocal()
        ui.update { it.copy(settings = settings, page = when {
            settings == null -> Page.Setup
            secret == null -> Page.Device
            else -> Page.Home
        }) }
        if (settings == null) return
        if (secret != null) {
            checkPermitClock()
            showLocal(DraftSync(getApplication(), wifi, vault, settings, secret), secret)
            startSync()
        }
        QueueDeliveryWorker.schedule(getApplication())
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
        acceptSession(result)
    }

    fun changePassword(password: String, confirmation: String) = runAction {
        require(password.codePointCount(0, password.length) in 12..128) { "Введите от 12 до 128 символов" }
        require(password == confirmation) { "Пароли не совпадают" }
        val settings = checkNotNull(ui.value.settings)
        wifi.confirm(settings)
        val result = wifi.request(settings.origin, "/auth/password", "POST",
            JSONObject().put("newPassword", password), checkNotNull(token))
        acceptSession(result)
    }

    private suspend fun acceptSession(response: JSONObject) {
        val secret = response.getString("sessionToken")
        syncJob?.cancelAndJoin()
        stopSignals()
        session.accept(secret)
        hideLocal()
        if (response.getString("status") == "password_change_required") {
            ui.update { it.copy(page = Page.Password) }
        } else {
            ui.update { it.copy(page = Page.Home) }
            startSync()
        }
    }

    private fun hideLocal() {
        ui.update { it.copy(profile = null, drafts = emptyList(), draftAccess = false, otherPending = 0, recoveryNotice = null,
            catalog = null, inventory = null, inventoryPending = false, pendingInbound = emptyList(), inboundAccess = false, techCards = null,
            transferStatuses = emptyList(), receiptNetwork = null) }
    }

    private suspend fun checkPermitClock() = session.hideExpiredPermit(::hideLocal)

    internal suspend fun checkUpdate(): UpdateDeferral {
        val state = ui.value
        val settings = state.settings ?: return UpdateDeferral.Inventory
        val secret = token ?: return UpdateDeferral.Receipt
        val current = permit ?: return UpdateDeferral.Receipt
        return updatePreflight(getApplication(), settings, current.author, state.profile?.role,
            confirm = { wifi.confirm(settings) }) { path ->
            check(session.owns(secret, current) && current.time(permitClock(getApplication())) != null)
            wifi.request(settings.origin, path, token = secret)
        }
    }

    fun openProfile() {
        if (!ui.value.busy && token != null) ui.update { it.copy(page = Page.Profile) }
    }

    fun openHome() {
        if (!ui.value.busy && token != null) ui.update { it.copy(page = Page.Home) }
    }

    internal suspend fun reserveRecords() = withReserveSession { _, _, current, store ->
        store.use { it.drafts().reserveHistory(checkNotNull(current.reserveType)) }
    }

    internal suspend fun reserveOptions() = withReserveSession { settings, secret, current, _ ->
        reserveBases(wifi, settings, secret, current)
    }

    internal suspend fun recordReserve(input: ReserveInput) = withReserveSession { settings, secret, current, store ->
        if (input.amount == null) check(input.basis in reserveBases(wifi, settings, secret, current))
        else check(ui.value.profile?.assignmentIds?.contains(input.basis.operation) == true)
        withContext(Dispatchers.IO) { vault.registerQueue(settings, current.author) }
        store.captureReserve(input, current) {
            check(session.owns(secret, current))
            permitClock(getApplication())
        }
        if (input.amount == null) startSync()
    }

    private suspend fun <T> withReserveSession(
        action: suspend (ServerSettings, String, OfflinePermit, ProfileStore) -> T,
    ): T {
        val secret = checkNotNull(token)
        val current = checkNotNull(permit)
        val settings = checkNotNull(ui.value.settings)
        check(current.reserveType != null && current.time(permitClock(getApplication())) != null)
        val result = action(settings, secret, current, ProfileStore(getApplication(), vault, settings, current.author))
        check(session.owns(secret, current))
        return result
    }

    internal val queueNetworkChanges get() = wifi.networkChanges
    private val criticalStartLock = Mutex()

    internal suspend fun workshopCriticalStart(operationId: String, action: StartAction, live: LiveStart?): StartView =
        operatorCommand { settings, secret, author ->
            criticalStart(wifi, vault, settings, secret, author, operationId, action, live)
        }

    internal suspend fun workshopMeasurement(operationId: String, input: MeasurementInput?): MeasurementView =
        operatorCommand { settings, secret, author ->
            mixingMeasurement(wifi, vault, settings, secret, author, operationId, input)
        }

    internal suspend fun workshopConsumption(operationId: String, action: ConsumptionAction): ConsumptionView =
        operatorCommand { settings, secret, author ->
            mixingConsumption(wifi, vault, settings, secret, author, operationId, action)
        }

    internal suspend fun workshopPreparation(operationId: String, action: PreparationAction): PreparationView =
        operatorCommand { settings, secret, author ->
            mixingPreparation(wifi, vault, settings, secret, author, operationId, action)
        }

    internal suspend fun workshopAck(operation: QueueOperation?, confirmation: AckConfirmation?) =
        operatorCommand { settings, secret, author ->
            versionAck(wifi, vault, settings, secret, author, operation, confirmation) { permitClock(getApplication()) }
        }

    internal suspend fun workshopSubmission(operationId: String, confirmed: SubmissionView?): SubmissionView =
        operatorCommand { settings, secret, author ->
            mixingSubmission(wifi, vault, settings, secret, author, operationId, confirmed)
        }

    internal suspend fun workshopRemaining(operationId: String, action: RemainingAction): RemainingView =
        operatorCommand { settings, secret, author ->
            confirmRemaining(wifi, vault, settings, secret, author, operationId, action)
        }

    internal suspend fun workshopClose(workshop: String, command: CloseCommand?) =
        workshopCommand("supervisor") { settings, secret, author ->
            closeMix(wifi, vault, settings, secret, author, workshop, command)
        }

    private suspend fun <T> operatorCommand(action: suspend (ServerSettings, String, String) -> T) =
        workshopCommand("operator", action = action)

    fun openDensity() {
        if (!ui.value.busy && ui.value.profile?.role == "operator") ui.update { it.copy(page = Page.Density) }
    }

    internal suspend fun density(command: DensityCommand?) =
        workshopCommand("operator", Page.Density) { settings, secret, author ->
            proposeDensity(wifi, vault, settings, secret, author, command)
        }

    fun openProductionQuality() {
        if (!ui.value.busy && ui.value.profile?.role == "qa") ui.update { it.copy(page = Page.ProductionQuality) }
    }

    internal suspend fun reviewProduction(command: QualityCommand?) =
        workshopCommand("qa", Page.ProductionQuality) { settings, secret, author ->
            productionQuality(wifi, vault, settings, secret, author, command)
        }

    private suspend fun <T> workshopCommand(role: String, page: Page = Page.WorkshopQueue, action: suspend (ServerSettings, String, String) -> T): T {
        val identity = session.identity
        return criticalStartLock.withLock {
            if (session.identity !== identity) throw CancellationException()
            val secret = checkNotNull(token)
            val network = wifi.networkChanges.value
            val settings = checkNotNull(ui.value.settings)
            val author = checkNotNull(permit).author
            check(ui.value.page == page && ui.value.profile?.role == role)
            try {
                withContext(Dispatchers.IO) { action(settings, secret, author) }
            } finally {
                if (session.identity !== identity || ui.value.page != page || wifi.networkChanges.value != network) {
                    throw CancellationException()
                }
            }
        }
    }

    internal suspend fun reportOutputDamage(code: String, report: JSONObject?): JSONObject {
        val role = checkNotNull(ui.value.profile).role
        check(canReadWorkshopQueue(role))
        return workshopCommand(role) { settings, secret, author ->
            outputDamage(wifi, vault, settings, secret, author, code, report)
        }
    }

    internal val queueSessionIdentity get() = session.identity

    internal suspend fun readWorkshopQueue(workshop: String?): OperatorQueueSnapshot {
        val secret = checkNotNull(token)
        val settings = checkNotNull(ui.value.settings)
        val role = checkNotNull(ui.value.profile).role
        val current = permit
        val result = readWorkshopQueue(wifi, settings, secret, workshop, role)
        if (current != null && session.owns(secret, current) && result.operations.any {
                it.mixError?.permitted == false && it.mixError != ui.value.profile?.mixErrors?.get(it.operationId)
            }) {
            val sync = DraftSync(getApplication(), wifi, vault, settings, secret)
            sync.rememberBlocks(current, role, result.operations)
            showLocal(sync, secret)
        }
        if (token != secret || ui.value.profile?.role != role || ui.value.page != Page.WorkshopQueue) throw CancellationException()
        return result
    }

    internal suspend fun supervisorReadings(operationId: String, section: JournalSection): JSONObject {
        val secret = checkNotNull(token)
        val identity = session.identity
        val network = wifi.networkChanges.value
        val settings = checkNotNull(ui.value.settings)
        check(ui.value.profile?.role == "supervisor" && ui.value.page == Page.WorkshopQueue)
        wifi.confirm(settings)
        val response = wifi.request(settings.origin, "/operations/$operationId/${section.path}", token = secret)
        if (session.identity !== identity || token != secret || ui.value.profile?.role != "supervisor" ||
            ui.value.page != Page.WorkshopQueue || wifi.networkChanges.value != network) throw CancellationException()
        return response
    }

    internal suspend fun reorderWorkshopQueue(command: QueueCommand) {
        val secret = checkNotNull(token)
        val identity = session.identity
        check(ui.value.profile?.role == "supervisor" && ui.value.page == Page.WorkshopQueue)
        try {
            sendQueueCommand(wifi, checkNotNull(ui.value.settings), secret, command)
        } finally {
            if (session.identity !== identity || ui.value.profile?.role != "supervisor" || ui.value.page != Page.WorkshopQueue) {
                throw CancellationException()
            }
        }
    }

    internal suspend fun requestWorkshopMaterials(target: MaterialRequestTarget, key: String?): MaterialRequestReceipt? {
        val secret = checkNotNull(token)
        val identity = session.identity
        check(ui.value.profile?.role == "supervisor" && ui.value.page == Page.WorkshopQueue)
        try {
            return workshopMaterialRequest(wifi, checkNotNull(ui.value.settings), secret, target, key)
        } finally {
            if (session.identity !== identity || ui.value.profile?.role != "supervisor" || ui.value.page != Page.WorkshopQueue) {
                throw CancellationException()
            }
        }
    }

    fun openWorkshopQueue() {
        if (!ui.value.busy && canReadWorkshopQueue(ui.value.profile?.role)) ui.update { it.copy(page = Page.WorkshopQueue) }
    }

    fun openTransferReceipts() {
        if (!ui.value.busy && canReadWorkshopQueue(ui.value.profile?.role)) ui.update { it.copy(page = Page.TransferReceipts) }
    }

    internal suspend fun readTransferReceipts(): TransferReceiptQueue = withReceiptSession { settings, secret ->
        loadTransferReceipts(wifi, settings, secret, vault)
    }

    internal suspend fun confirmTransferReceipt(command: TransferReceiptCommand): String = withReceiptSession { settings, secret ->
        sendTransferReceipt(wifi, settings, secret, command, vault)
    }

    private suspend fun <T> withReceiptSession(action: suspend (ServerSettings, String) -> T): T {
        val secret = checkNotNull(token)
        val identity = session.identity
        val role = ui.value.profile?.role
        val network = wifi.networkChanges.value
        check(canReadWorkshopQueue(role) && ui.value.page == Page.TransferReceipts)
        try {
            return action(checkNotNull(ui.value.settings), secret)
        } finally {
            if (session.identity !== identity || ui.value.profile?.role != role ||
                ui.value.page != Page.TransferReceipts || wifi.networkChanges.value != network
            ) throw CancellationException()
        }
    }

    fun openOrders() {
        if (!ui.value.busy && ui.value.profile?.role in techCardRoles) ui.update { it.copy(page = Page.Orders) }
    }

    internal fun orderRequest(path: String, body: JSONObject?, key: String?, received: (JSONObject) -> Unit) = runAction {
        checkPermitClock()
        require(ui.value.profile?.role in techCardRoles) { "Подтвердите полномочия по Wi-Fi" }
        val secret = checkNotNull(token)
        val settings = checkNotNull(ui.value.settings)
        wifi.confirm(settings)
        try {
            val result = wifi.request(settings.origin, path, if (body == null) "GET" else "POST", body, secret, key)
            require(secret == token) { "Войдите повторно" }
            received(result)
        } finally {
            if (body != null) nextSync = 0L
        }
    }

    fun openDrafts() {
        if (!ui.value.busy && ui.value.draftAccess) ui.update { it.copy(page = Page.Drafts) }
    }

    fun openCatalog() {
        if (!ui.value.busy && ui.value.catalog != null) ui.update { it.copy(page = Page.Catalog) }
    }

    fun openInventory() {
        if (!ui.value.busy && ui.value.inventory != null) ui.update { it.copy(page = Page.Inventory) }
    }

    fun openIncomingQuality() {
        if (!ui.value.busy && ui.value.profile?.role in setOf("qa", "chief")) {
            ui.update { it.copy(page = Page.IncomingQuality) }
        }
    }

    internal fun qualityAction(action: suspend (QualityRequest) -> Unit) = runAction {
        checkPermitClock()
        val state = ui.value
        val secret = checkNotNull(token)
        val settings = checkNotNull(state.settings)
        require(state.profile?.role in inventoryRoles && permit != null) { "Подтвердите полномочия по Wi-Fi" }
        val current = checkNotNull(permit)
        wifi.confirm(settings)
        try {
            action(object : QualityRequest {
                override fun uploads(caseId: String): OriginalUploads {
                    require(session.owns(secret, current)) { "Войдите повторно" }
                    val source = uploadSource(state.profile?.role) ?: error("Нет доступа к загрузке")
                    return OriginalUploads(getApplication(), settings, current.author, source, caseId)
                }

                override suspend fun request(path: String, body: JSONObject?, key: String?, method: String): JSONObject {
                    require(session.owns(secret, current)) { "Войдите повторно" }
                    val revision = current.scopeRevision.takeIf { method != "GET" && "/files/" in path }
                    if (revision != null && method == "PUT" && "/parts/" !in path) {
                        val sync = DraftSync(getApplication(), wifi, vault, settings, secret)
                        val source = sync.prepareUpload(current) {
                            session.owns(secret, current) && current.time(permitClock(getApplication())) != null
                        }
                        require(source != null && source == uploadSource(state.profile?.role)) {
                            "Подтвердите полномочия по Wi-Fi"
                        }
                    }
                    return wifi.request(settings.origin, path, method, body, secret, key, uploadRevision = revision)
                }
            })
        } finally {
            nextSync = 0L
        }
    }

    fun openTechCards() {
        if (!ui.value.busy && ui.value.techCards != null) ui.update { it.copy(page = Page.TechCards) }
    }

    fun writeTechCard(path: String, body: JSONObject, key: String, onSaved: () -> Unit) = runAction {
        checkPermitClock()
        require(ui.value.profile?.role in techCardRoles && ui.value.techCards != null) { "Подтвердите полномочия по Wi-Fi" }
        val settings = checkNotNull(ui.value.settings)
        wifi.confirm(settings)
        try {
            wifi.request(settings.origin, path, "POST", body, checkNotNull(token), key)
            onSaved()
        } finally {
            nextSync = 0L
        }
    }

    fun saveWarehouseItem(item: CatalogItem, onSaved: () -> Unit) = runAction {
        checkPermitClock()
        require(ui.value.profile?.role == "warehouse" && ui.value.profile?.workshops?.isNotEmpty() == true &&
            ui.value.catalog != null && item.valid()) { "Подтвердите складские полномочия по Wi-Fi" }
        val settings = checkNotNull(ui.value.settings)
        wifi.confirm(settings)
        wifi.request(settings.origin, "/items", "POST", item.json(), checkNotNull(token), item.itemId)
        onSaved()
        nextSync = 0L
        startSync()
    }

    fun refresh() = startSync()

    private suspend fun showLocal(sync: DraftSync, secret: String, confirmedCritical: Boolean = false) {
        val current = permit ?: return
        if (current.time(permitClock(getApplication())) == null) {
            hideLocal()
            return
        }
        val store = sync.store(current.author)
        val profile = store.use { it.profiles().get(current.author) } ?: return
        val confirmed = JSONObject(profile.confirmedJson)
        val view = profileView(confirmed)
        val matching = confirmed.optLong("scopeRevision", -1) == current.scopeRevision &&
            confirmed.optLong("approvalEpoch", -1) == current.approvalEpoch
        val catalog = if (matching && view.role in catalogRoles) confirmed.optJSONObject("catalog")?.let(CatalogSnapshot::from) else null
        val inventory = if (matching && view.role in inventoryRoles) confirmed.optJSONObject("inventory")?.let(InventorySnapshot::from) else null
        val statuses = if (matching && canReadWorkshopQueue(view.role))
            confirmed.optJSONObject("transferReceipts")?.let(::transferStatuses).orEmpty() else emptyList()
        val canInbound = current.canInbound && view.role == "warehouse"
        val inbound = if (canInbound) store.inboundViews() else emptyList()
        val cards = if (matching && view.role in techCardRoles) confirmed.optJSONObject("cards")?.let(TechCardsSnapshot::from) else null
        val canWrite = current.canWrite && view.role == "chief"
        val drafts = if (canWrite) store.draftViews() else emptyList()
        val settings = ui.value.settings ?: return
        val otherPending = withContext(Dispatchers.IO) { vault.otherQueueCount(settings, current.author) }
        if (session.owns(secret, current) && current.time(permitClock(getApplication())) != null) {
            ui.update { it.copy(profile = view, transferStatuses = statuses, drafts = drafts, draftAccess = canWrite, otherPending = otherPending, catalog = catalog,
                inventoryPending = it.inventoryPending && (!confirmedCritical || syncPending),
                inventory = inventory, pendingInbound = inbound, inboundAccess = canInbound, techCards = cards) }
        }
    }

    private fun stopSignals() {
        signalsJob?.cancel()
        signalsJob = null
        syncPending = false
    }

    private fun watchSignals(settings: ServerSettings, secret: String) {
        if (signalsJob?.isActive == true) return
        val identity = session.identity
        signalsJob = viewModelScope.launch {
            var connected = false
            fun requestSync(critical: Boolean = false) {
                if (!isActive || session.identity !== identity) return
                if (critical) ui.update { it.copy(inventoryPending = true) }
                syncPending = true
                if (!ui.value.busy) startSync()
            }
            try {
                signals(wifi, settings, secret).collect { signal ->
                    if (signal == SyncSignal.Connected) connected = true else requestSync(signal == SyncSignal.Critical)
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // A failed upgrade leaves the normal REST poll in charge.
            }
            if (connected) requestSync()
        }
    }

    private fun startSync() {
        if (syncJob?.isActive == true || ui.value.page !in setOf(Page.Home, Page.Profile, Page.Drafts, Page.Catalog, Page.Inventory, Page.TechCards, Page.Density, Page.ProductionQuality, Page.IncomingQuality, Page.Orders, Page.WorkshopQueue, Page.TransferReceipts)) return
        val secret = token ?: return
        val settings = ui.value.settings ?: return
        val sync = DraftSync(getApplication(), wifi, vault, settings, secret, syncTrace)
        syncPending = false
        syncJob = viewModelScope.launch {
            val known = permit
            val network = wifi.networkChanges.value
            try {
                syncTrace?.invoke("start network=$network reconnect=$reconnect known=${known != null}")
                sync.refresh(known, reconnect,
                    discardPermit = {
                        hideLocal()
                        session.clearPermit(secret)
                    },
                    publishAccess = { profile, current ->
                        session.publishPermit(secret, current)
                        syncTrace?.invoke("published permit=${current != null}")
                        watchSignals(settings, secret)
                        if (current == null) ui.update { it.copy(profile = profile) }
                        else showLocal(sync, secret, confirmedCritical = true)
                    },
                    localChanged = { showLocal(sync, secret) },
                )
                val renewed = permit
                val source = uploadSource(ui.value.profile?.role)
                if (renewed != null && renewed.id != known?.id && source != null) {
                    withContext(Dispatchers.IO) {
                        if (vault.uploadCases(uploadOwner(settings, renewed.author, source)).isNotEmpty()) {
                            QueueDeliveryWorker.schedule(getApplication())
                        }
                    }
                }
                reconnect = false
                backoff = 5_000
                nextSync = SystemClock.elapsedRealtime() + pollMillis
                syncTrace?.invoke("complete network=${wifi.networkChanges.value}")
                ui.update { it.copy(syncError = null, receiptNetwork = network) }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (token != secret) return@launch
                syncTrace?.invoke("failed network=${wifi.networkChanges.value} ${syncFailureStatus(error)}")
                if (error is ApiRejected && error.code == "password_change_required") {
                    stopSignals()
                    hideLocal()
                    session.clearPermit(secret)
                    ui.update { it.copy(page = Page.Password, syncError = null) }
                    return@launch
                }
                if ((error is ApiRejected && error.status in listOf(401, 403) &&
                        error.code != "invalid_offline_proof") || error is ServerScopeChanged) {
                    stopSignals()
                    hideLocal()
                    ui.update { it.copy(page = Page.Device, status = null, error = error.message, syncError = null) }
                    session.revoke()
                    QueueDeliveryWorker.schedule(getApplication())
                    if (known?.canQueue == true && error is ApiRejected && error.code != "device_not_approved") {
                        try {
                            sync.push(sync.store(known.author), deliveryOnly = true) {}
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (_: Exception) {
                            // Local originals remain available for the same author after personal sign-in.
                        }
                    }
                    return@launch
                }
                if (permit == null || error is SSLException) hideLocal()
                if (error is IOException && error !is ApiRejected) reconnect = true
                nextSync = SystemClock.elapsedRealtime() + backoff
                backoff = (backoff * 2).coerceAtMost(60_000)
                ui.update { it.copy(syncError = message(error)) }
            }
        }
    }

    private suspend fun requireDraftAccess(): Pair<OfflinePermit, DraftSync> {
        checkPermitClock()
        val current = permit
        require(current != null && current.canWrite && current.time(permitClock(getApplication())) != null) {
            "Подтвердите допуск по Wi-Fi"
        }
        return current to DraftSync(getApplication(), wifi, vault, checkNotNull(ui.value.settings), checkNotNull(token))
    }

    fun saveDraft(version: DraftVersion?, dependency: String?, spec: DraftSpec, onSaved: () -> Unit) = runAction {
        val (current, sync) = requireDraftAccess()
        val secret = checkNotNull(token)
        val settings = checkNotNull(ui.value.settings)
        withContext(Dispatchers.IO) { vault.registerQueue(settings, current.author) }
        QueueDeliveryWorker.schedule(getApplication())
        sync.store(current.author).saveDraft(
            DraftEdit(version?.id ?: UUID.randomUUID().toString(), version?.revision ?: 0, dependency, spec), current,
        ) {
            require(session.owns(secret, current)) { "Подтвердите допуск по Wi-Fi" }
            permitClock(getApplication())
        }
        onSaved()
        showLocal(sync, secret)
    }

    fun saveInbound(actionId: String, input: InboundReceipt, onSaved: () -> Unit) = runAction {
        checkPermitClock()
        val current = permit
        val state = ui.value
        require(current?.canInbound == true && state.inboundAccess &&
            state.inventory?.locations?.any { it.locationId == input.locationId } == true &&
            state.catalog?.items?.any { it.itemId == input.itemId && it.kind in setOf("raw", "material") } == true) {
            "Подтвердите складские полномочия по Wi-Fi"
        }
        val secret = checkNotNull(token)
        val settings = checkNotNull(state.settings)
        val sync = DraftSync(getApplication(), wifi, vault, settings, secret)
        withContext(Dispatchers.IO) { vault.registerQueue(settings, current.author) }
        QueueDeliveryWorker.schedule(getApplication())
        sync.store(current.author).saveInbound(actionId, input, current) {
            require(session.owns(secret, current)) { "Подтвердите допуск по Wi-Fi" }
            permitClock(getApplication())
        }
        onSaved()
        showLocal(sync, secret)
        nextSync = 0L
    }

    fun restoreDraft(input: String) = runAction {
        val id = input.trim().lowercase()
        require(validUuid(id)) { "Укажите UUID черновика" }
        val (current, sync) = requireDraftAccess()
        sync.confirm()
        sync.restoreDraft(sync.store(current.author), id)
        showLocal(sync, checkNotNull(token))
    }

    fun restorePrivateBackups() = runAction {
        checkPermitClock()
        val current = permit
        require(current?.canQueue == true) { "Подтвердите допуск по Wi-Fi" }
        val secret = checkNotNull(token)
        val settings = checkNotNull(ui.value.settings)
        val sync = DraftSync(getApplication(), wifi, vault, settings, secret)
        ui.update { it.copy(recoveryNotice = null) }
        val result = PrivateBackup(wifi, settings, secret).restore(sync.store(current.author))
        showLocal(sync, secret)
        if (secret == token) {
            ui.update { it.copy(recoveryNotice =
                "Добавлено оригиналов: ${result.added}. Расхождений: ${result.conflicts}. Неполных или повреждённых копий: ${result.incomplete + result.unavailable}.") }
            startSync()
        }
    }

    fun logout() = runAction {
        val settings = checkNotNull(ui.value.settings)
        syncJob?.cancelAndJoin()
        stopSignals()
        session.logout(settings) {
            hideLocal()
            ui.update { it.copy(page = Page.Login, syncError = null) }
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
                    syncJob?.cancelAndJoin()
                    stopSignals()
                    hideLocal()
                    ui.update { it.copy(page = Page.Device, status = null, syncError = null) }
                    try {
                        session.revoke()
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        // Fail closed in memory when the protected session cannot be cleared.
                    }
                }
                ui.update { it.copy(error = message(error)) }
            } finally {
                ui.update { it.copy(busy = false) }
            }
        }
    }

    private fun message(error: Exception): String = when (error) {
        is SSLException -> "Не удалось подтвердить подлинность HTTPS-сервера"
        is WifiUnavailable, is ApiRejected, is IllegalArgumentException -> error.message ?: "Действие не выполнено"
        is IOException -> "Сервер недоступен по Wi-Fi"
        else -> "Не удалось завершить действие. Проверьте подключение и защищённое хранилище."
    }

    override fun onCleared() = wifi.close()
}

@Composable
private fun FoundationApp(model: FoundationModel = viewModel()) {
    val ui by model.state.collectAsStateWithLifecycle()
    // Keep only the workshop ID across removal of the queue controls during a rights refresh.
    val queueSelection = remember(model.queueSessionIdentity, ui.page) { mutableStateOf<String?>(null) }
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
            ui.syncError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            if (ui.busy) Text("Выполняется действие…")
            ui.profile?.mixErrors?.forEach { (operation, warning) ->
                Text("Последние подтверждённые данные · ПЗ ${warning.order} · замес $operation\n" +
                    "${warning.message} Новые циклы запрещены.", color = MaterialTheme.colorScheme.error)
            }
            if (ui.transferStatuses.isNotEmpty()) {
                val network by model.queueNetworkChanges.collectAsStateWithLifecycle()
                ReceiptIndicator(ui.transferStatuses, ui.syncError != null || network != ui.receiptNetwork,
                    ui.page == Page.TransferReceipts)
            }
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
                    if (ui.otherPending > 0) Text("Ожидают отправки в других очередях: ${ui.otherPending}")
                    Button(enabled = !ui.busy, onClick = model::openProfile) { Text("Профиль") }
                    if (canReadWorkshopQueue(ui.profile?.role)) {
                        Button(enabled = !ui.busy, onClick = model::openWorkshopQueue) { Text("Очередь участка") }
                        Button(enabled = !ui.busy, onClick = model::openTransferReceipts) { Text("Приёмка упаковок") }
                    }
                    if (ui.profile?.role in setOf("operator", "supervisor")) key(model.queueSessionIdentity, ui.profile?.role) {
                        ReserveControls(ui.profile?.role == "operator", model::reserveOptions, model::recordReserve,
                            model::reserveRecords, model::refresh)
                    }
                    if (ui.profile?.role in techCardRoles) Button(enabled = !ui.busy, onClick = model::openOrders) { Text("ПЗ") }
                    if (ui.draftAccess) Button(enabled = !ui.busy, onClick = model::openDrafts) { Text("Личные черновики ПЗ") }
                    if (ui.catalog != null) Button(enabled = !ui.busy, onClick = model::openCatalog) { Text("Номенклатура") }
                    if (ui.profile?.role == "operator") Button(enabled = !ui.busy, onClick = model::openDensity) {
                        Text("Исправить плотность")
                    }
                    if (ui.profile?.role == "qa") Button(enabled = !ui.busy, onClick = model::openProductionQuality) {
                        Text("Производственный контроль")
                    }
                    if (ui.inventory != null) Button(enabled = !ui.busy, onClick = model::openInventory) { Text("Склад") }
                    if (ui.profile?.role in setOf("qa", "chief") && ui.inventory != null) {
                        Button(enabled = !ui.busy, onClick = model::openIncomingQuality) { Text("Входной контроль") }
                    }
                    if (ui.techCards != null) Button(enabled = !ui.busy, onClick = model::openTechCards) { Text("Техкарты") }
                    OutlinedButton(enabled = !ui.busy, onClick = model::logout) { Text("Выйти") }
                }
                Page.Catalog -> {
                    ui.catalog?.let { catalog ->
                        CatalogScreen(catalog, ui.profile?.role == "warehouse" && ui.profile?.workshops?.isNotEmpty() == true,
                            ui.busy, model)
                    } ?: Text("Подтвердите допуск по Wi-Fi")
                    OutlinedButton(enabled = !ui.busy, onClick = model::openHome) { Text("На главный экран") }
                }
                Page.Inventory -> {
                    ui.inventory?.let { inventory ->
                        InventoryScreen(inventory, ui.inventoryPending, ui.catalog?.items.orEmpty(), ui.pendingInbound, ui.inboundAccess,
                            ui.busy, ui.recoveryNotice, model)
                    } ?: Text("Подтвердите допуск по Wi-Fi")
                    OutlinedButton(enabled = !ui.busy, onClick = model::openHome) { Text("На главный экран") }
                }
                Page.Density -> {
                    if (ui.profile?.role == "operator") key(model.queueSessionIdentity, ui.profile?.workshops) {
                        DensityScreen(model::density)
                    }
                    OutlinedButton(onClick = model::openHome) { Text("На главный экран") }
                }
                Page.ProductionQuality -> {
                    if (ui.profile?.role == "qa") key(model.queueSessionIdentity, ui.profile?.workshops) {
                        ProductionQualityScreen(model::reviewProduction)
                    }
                    OutlinedButton(onClick = model::openHome) { Text("На главный экран") }
                }
                Page.IncomingQuality -> {
                    val inventory = ui.inventory
                    if (ui.profile?.role in setOf("qa", "chief") && inventory != null) {
                        IncomingQualityScreen(ui.profile?.role == "qa", ui.catalog?.items.orEmpty(), inventory.positions,
                            ui.busy, model::qualityAction)
                    } else Text("Подтвердите полномочия по Wi-Fi")
                    OutlinedButton(enabled = !ui.busy, onClick = model::openHome) { Text("На главный экран") }
                }
                Page.TechCards -> {
                    ui.techCards?.let { cards ->
                        TechCardsScreen(cards, ui.catalog?.items.orEmpty().filter { it.kind != "finished" }, ui.busy, model)
                    } ?: Text("Подтвердите допуск по Wi-Fi")
                    OutlinedButton(enabled = !ui.busy, onClick = model::openHome) { Text("На главный экран") }
                }
                Page.WorkshopQueue -> {
                    val viewer = ui.profile?.takeIf { canReadWorkshopQueue(it.role) }
                    key(model.queueSessionIdentity) {
                        if (viewer != null) key(viewer.role) { OutputDamageButton(model::reportOutputDamage) }
                        WorkshopQueueScreen(viewer, model.queueNetworkChanges, model::reorderWorkshopQueue,
                            model::requestWorkshopMaterials, model::workshopCriticalStart, model::workshopMeasurement,
                            model::workshopConsumption, model::workshopRemaining, model::workshopSubmission,
                            model::supervisorReadings, model::workshopPreparation, model::workshopClose,
                            acknowledge = model::workshopAck, selection = queueSelection, read = model::readWorkshopQueue)
                    }
                    OutlinedButton(enabled = !ui.busy, onClick = model::openHome) { Text("На главный экран") }
                }
                Page.TransferReceipts -> {
                    if (canReadWorkshopQueue(ui.profile?.role)) key(model.queueSessionIdentity, ui.profile?.role) {
                        TransferReceiptScreen(ui.transferStatuses, model.queueNetworkChanges, model::readTransferReceipts, model::confirmTransferReceipt)
                    }
                    OutlinedButton(enabled = !ui.busy, onClick = model::openHome) { Text("На главный экран") }
                }
                Page.Orders -> {
                    if (ui.profile?.role in techCardRoles)
                        ProductionOrderScreen(ui.profile?.role == "chief", ui.busy, ui.catalog?.items.orEmpty(), ui.techCards,
                            OrderRequest(model::orderRequest))
                    else Text("Подтвердите полномочия по Wi-Fi")
                    OutlinedButton(enabled = !ui.busy, onClick = model::openHome) { Text("На главный экран") }
                }
                Page.Drafts -> {
                    if (ui.draftAccess) DraftScreen(ui.drafts, ui.recoveryNotice, ui.busy, ui.catalog?.items.orEmpty(), ui.techCards, model)
                    else Text("Подтвердите допуск по Wi-Fi")
                    OutlinedButton(enabled = !ui.busy, onClick = model::openHome) { Text("На главный экран") }
                }
                Page.Profile -> {
                    Text("Профиль", style = MaterialTheme.typography.titleLarge)
                    ui.profile?.let { profile ->
                        Text(profile.name, style = MaterialTheme.typography.titleMedium)
                        Text(roleLabels[profile.role] ?: profile.role)
                        Text(if (profile.workshops.isEmpty()) "Участки не назначены" else "Участки · ${profile.workshops.joinToString(", ")}")
                    }
                    if (ui.profile == null) Text("Подтвердите допуск по Wi-Fi")
                    Button(enabled = !ui.busy, onClick = model::refresh) { Text("Обновить профиль") }
                    OutlinedButton(enabled = !ui.busy, onClick = model::openHome) { Text("На главный экран") }
                    val scope = rememberCoroutineScope()
                    var checking by remember { mutableStateOf(false) }
                    var result by remember { mutableStateOf<UpdateDeferral?>(null) }
                    OutlinedButton(enabled = !ui.busy && !checking, onClick = {
                        checking = true
                        result = null
                        scope.launch {
                            try {
                                result = model.checkUpdate()
                            } finally {
                                checking = false
                            }
                        }
                    }) { Text(if (checking) "Проверяем данные…" else "Проверить данные перед обновлением") }
                    result?.let { Text("Плановое обновление отложено. ${it.reason}") }
                }
            }
        }
    }
}

private data class DraftForm(val version: DraftVersion?, val dependency: String?, val spec: DraftSpec?)

@Composable
private fun CatalogScreen(catalog: CatalogSnapshot, canCreate: Boolean, busy: Boolean, model: FoundationModel) {
    var item by remember { mutableStateOf<CatalogItem?>(null) }
    Text("Номенклатура", style = MaterialTheme.typography.titleLarge)
    Text("Подтверждено сервером: ${catalog.asOf}")
    if (canCreate) {
        val editing = item
        if (editing == null) {
            Button(enabled = !busy, onClick = { item = CatalogItem(UUID.randomUUID().toString(), "", "", "raw", "") }) {
                Text("Добавить материал")
            }
        } else {
            CatalogItemEditor(editing, warehouse = true, busy = busy) { model.saveWarehouseItem(it) { item = null } }
            TextButton(enabled = !busy, onClick = { item = null }) { Text("Закрыть редактор") }
        }
    }
    OutlinedButton(enabled = !busy, onClick = model::refresh) { Text("Обновить номенклатуру") }
    if (catalog.items.isEmpty()) Text("В общей номенклатуре пока нет позиций")
    for (entry in catalog.items) CatalogItemSummary(entry)
}

@Composable
private fun DraftScreen(drafts: List<DraftView>, recoveryNotice: String?, busy: Boolean, items: List<CatalogItem>,
                        cards: TechCardsSnapshot?, model: FoundationModel) {
    var form by remember { mutableStateOf<DraftForm?>(null) }
    var restoreId by remember { mutableStateOf("") }
    Text("Личные черновики ПЗ", style = MaterialTheme.typography.titleLarge)
    form?.let { draft ->
        key(draft) {
            var title by remember { mutableStateOf(draft.spec?.title.orEmpty()) }
            var description by remember { mutableStateOf(draft.spec?.description.orEmpty()) }
            var projectCode by remember { mutableStateOf(draft.spec?.parameters?.optString("projectCode").orEmpty()) }
            var proposed by remember { mutableStateOf(draft.spec?.proposedItems) }
            var plan by remember { mutableStateOf(draft.spec?.orderPlan?.let(::JSONObject)) }
            var editing by remember { mutableStateOf<CatalogItem?>(null) }
            OutlinedTextField(title, { title = it }, enabled = !busy, label = { Text("Название") }, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(description, { description = it }, enabled = !busy,
                label = { Text("Описание") }, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(projectCode, { projectCode = it }, enabled = !busy,
                label = { Text("Код проекта (необязательно)") }, modifier = Modifier.fillMaxWidth())
            for (entry in proposed.orEmpty()) {
                CatalogItemSummary(entry)
                TextButton(enabled = !busy && editing == null, onClick = { editing = entry }) { Text("Редактировать позицию") }
                TextButton(enabled = !busy && editing == null, onClick = { proposed = proposed.orEmpty().filter { it.itemId != entry.itemId } }) {
                    Text("Убрать позицию")
                }
            }
            val entry = editing
            if (entry != null) {
                CatalogItemEditor(entry, warehouse = false, busy = busy) { saved ->
                    val current = proposed.orEmpty()
                    proposed = if (current.any { it.itemId == saved.itemId }) current.map { if (it.itemId == saved.itemId) saved else it }
                        else current + saved
                    editing = null
                }
                TextButton(enabled = !busy, onClick = { editing = null }) { Text("Отменить изменение позиции") }
            } else if (proposed.orEmpty().size < 16) {
                TextButton(enabled = !busy, onClick = {
                    val id = UUID.randomUUID().toString()
                    editing = CatalogItem(id, "PZ-$id", "", "finished", "")
                }) {
                    Text("Добавить приватную позицию")
                }
            }
            OrderPlanEditor(plan ?: JSONObject(), { plan = it }, items, proposed.orEmpty(), cards,
                editableSource = true, chief = true, enabled = !busy)
            Button(enabled = !busy && editing == null, onClick = {
                val parameters = draft.spec?.parameters?.let { JSONObject(it.toString()) } ?: JSONObject().put("version", 1)
                if (projectCode.isBlank()) parameters.remove("projectCode") else parameters.put("projectCode", projectCode)
                model.saveDraft(draft.version, draft.dependency,
                    DraftSpec(title, description, parameters.takeIf { it.length() > 1 }, proposed, plan?.let(::canonicalOrderPlan))) { form = null }
            }) { Text("Сохранить черновик") }
            TextButton(enabled = !busy, onClick = { form = null }) { Text("Закрыть редактор") }
        }
    } ?: run {
        Button(enabled = !busy, onClick = { form = DraftForm(null, null, null) }) { Text("Новый черновик") }
        OutlinedButton(enabled = !busy, onClick = model::refresh) { Text("Синхронизировать") }
        for (draft in drafts) {
            val version = draft.version
            HorizontalDivider()
            Text(version.spec.title.ifBlank { "Без названия" }, style = MaterialTheme.typography.titleMedium)
            Text(version.spec.description)
            DraftOrderActions(draft, busy, OrderRequest(model::orderRequest)) { selected ->
                form = DraftForm(version, draft.dependency, selected)
            }
            version.spec.proposedItems.orEmpty().forEach { CatalogItemSummary(it) }
            version.spec.parameters?.optString("projectCode")?.takeIf { it.isNotBlank() }?.let { Text("Код проекта · $it") }
            Text("${draft.status} · ревизия ${version.revision}")
            draft.outbox?.let { outbox ->
                Text(if (outbox.backupId != null) "Резервная копия подтверждена" else "Резервная копия не подтверждена")
                if (outbox.backupId == null && outbox.delivery != "received") {
                    Text("При утрате устройства эта правка может быть потеряна.", color = MaterialTheme.colorScheme.error)
                }
                val reason = when (outbox.reasonCode) {
                    "account_blocked" -> "Учётная запись была заблокирована"
                    "device_not_approved" -> if (outbox.processing == "conflict") {
                        "Исходное устройство отозвано или его эпоха изменилась. Оригинал сохранён для разбора."
                    } else "Изменилась эпоха устройства доставки. Повторите восстановление копий."
                    "invalid_offline_proof" -> "Сервер не подтвердил происхождение или время оригинала"
                    "version_stale" -> "Исходная ревизия устарела"
                    "permission_denied" -> "Сервер потребовал повторной проверки полномочий"
                    "idempotency_mismatch" -> "Под этим ID уже сохранён другой оригинал"
                    "item_conflict" -> "В черновике есть повторяющийся идентификатор или артикул"
                    else -> null
                }
                reason?.let { Text(it) }
            }
            SelectionContainer { Text(version.id, style = MaterialTheme.typography.bodySmall) }
            if (!draft.blocked) {
                TextButton(enabled = !busy, onClick = {
                    form = DraftForm(version, draft.dependency, version.spec)
                }) { Text("Редактировать") }
            } else draft.server?.let { server ->
                Text("Серверная ревизия ${server.revision} · ${server.spec.title.ifBlank { "Без названия" }}")
                Text(server.spec.description)
                server.spec.proposedItems.orEmpty().forEach { CatalogItemSummary(it) }
                server.spec.parameters?.optString("projectCode")?.takeIf { it.isNotBlank() }?.let { Text("Код проекта · $it") }
                TextButton(enabled = !busy, onClick = { form = DraftForm(server, null, version.spec) }) {
                    Text("Подготовить правку от серверной ревизии")
                }
            }
        }
        HorizontalDivider()
        OutlinedButton(enabled = !busy, onClick = model::restorePrivateBackups) { Text("Восстановить мои резервные копии") }
        recoveryNotice?.let { Text(it) }
        OutlinedTextField(restoreId, { restoreId = it }, enabled = !busy, singleLine = true,
            label = { Text("UUID черновика для восстановления") }, modifier = Modifier.fillMaxWidth())
        OutlinedButton(enabled = !busy && restoreId.isNotBlank(), onClick = { model.restoreDraft(restoreId) }) {
            Text("Восстановить серверную копию")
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
