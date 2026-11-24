package ru.productionmf.v2

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import kotlinx.coroutines.CancellationException

class ServerScopeChanged : IllegalArgumentException("Серверная среда изменилась")

suspend fun WifiApi.confirm(settings: ServerSettings) {
    val response = request(settings.origin, "/environment")
    if (response.getString("environment") != settings.environment ||
        response.getString("instanceId") != settings.instanceId) throw ServerScopeChanged()
}

suspend fun WifiApi.revoke(settings: ServerSettings, token: String) {
    confirm(settings)
    try {
        request(settings.origin, "/auth/logout", "POST", token = token)
    } catch (error: ApiRejected) {
        if (error.status != 401 && error.status != 403) throw error
    }
}

class LogoutWorker(context: Context, parameters: WorkerParameters) : CoroutineWorker(context, parameters) {
    override suspend fun doWork(): Result {
        val id = inputData.getString("id") ?: return Result.failure()
        val vault = Vault(applicationContext)
        try {
            val pending = vault.pendingLogout(id) ?: return Result.success()
            val settings = ServerSettings.from(pending)
            WifiApi(applicationContext).use { api -> api.revoke(settings, pending.getString("token")) }
            vault.finishLogout(id)
            return Result.success()
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            return Result.retry()
        }
    }

    companion object {
        fun enqueue(context: Context, id: String) {
            val request = OneTimeWorkRequestBuilder<LogoutWorker>()
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .setInputData(workDataOf("id" to id))
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork("logout.$id", ExistingWorkPolicy.KEEP, request)
        }
    }
}
