package ru.productionmf.v2

import org.json.JSONObject

internal fun QueueDeviceUi.measureAndSubmit(version: String) {
    for (choice in listOf("Вязкость · Па·с", "Плотность · г/см³", "Тонкость помола · мкм",
        "Доля сухого остатка · %", "Фактическая масса суспензии")) {
        press("Измерение · Учебный замес")
        await("Версия измерения · $version")
        await("Новая цель вязкости · 2 Па·с")
        press("Без привязки к показателю")
        press(choice)
        if (choice.contains(" · ")) {
            type("Параметр", choice.substringBefore(" · "))
            type("Метод измерения", "Тест")
            type("Числовое значение", "2")
        } else type("Числовое значение", "18")
        press("Отправить измерение")
        await("Измерение подтверждено сервером")
        press("Закрыть")
    }
    press("На проверку · Учебный замес")
    await("Версия передачи · $version")
    press("Передать весь замес на проверку")
    awaitContaining("Замес передан на проверку. Квитанция")
}

internal fun QueueDeviceUi.reviewTransition(data: JSONObject, blocked: Boolean) {
    val base = data.getString("versionId")
    val version = data.getString("effective")
    press("Журнал замеса · Учебный замес")
    awaitContaining("Запуск · $base")
    awaitContaining("Действуют требования · $version")
    awaitContaining("Передача №1")
    awaitContaining(data.getString("submission"))
    if (blocked) {
        awaitContaining("Конфликт передачи версии $base")
        awaitContaining("Конфликт передачи прежней версии блокирует закрытие замеса")
        assertMissing("Закрыть замес", "Подтвердить закрытие")
        return
    }
    awaitContaining("Версия замера · $base")
    awaitContaining("Версия замера · $version")
    await("Версия ПЗ $version")
    await("До допуска ОТК остаток недоступен.")
    press("Место прихода · Замес")
    type("Номер партии", "LIVE")
    type("Код упаковки", "LIVE")
    type("Вид упаковки", "Бак")
    press("Закрыть замес")
    press("Подтвердить закрытие")
    await("Нет квитанции. Проверьте Wi-Fi и сеанс.")
}
