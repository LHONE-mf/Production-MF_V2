# Phase I — состояние кандидата

## 13 декабря 2026 · Приёмка Android-ввода потерь подготовки

[№66](https://github.com/LHONE-mf/Production-MF_V2/pull/66) принят после независимого Business-ревью точной ревизии. Ветка `candidate/phase-i` продвинута обычным fast-forward с `a4c9fdc4dac2fca15a0e9ec70efd7fd90edfdc54` на [b881f323266345215cb0fb08356ed6944ef78b30](https://github.com/LHONE-mf/Production-MF_V2/commit/b881f323266345215cb0fb08356ed6944ef78b30). Удалённый SHA подтверждён. Дерево кандидата и проверенной ревизии GitHub `d25b18a0d908f8222831d1ef58eb5c67cef07dcd` совпадает — `a3392a654990cd50ccc173a7216d8f35c5e3dadc`.

[C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49138771996) прошёл с первой попытки, 4/4 задания. C0 локально пройден, в Actions отфильтрован по путям. [API 35, HTTPS и SQL](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49138771996/job/151158573217) подтвердили сценарий 7, №36/49 и A6.1–2. При 20 кг и резерве 18 кг оператор указал 16 кг в замес и 2 кг потерь с причиной. После потери ответа и ручного повтора исходная квитанция восстановлена, движение −18 кг одно, остаток 2 кг, резерв 0. Пройдены смена сотрудника, четыре отказа 409 и оба режима без потерь. При приёмке CI повторно не запускали. Физические M1–M8 / L1–L4 и полный перезапуск устройства открыты. Диагностика №64 остаётся отдельно.

## C2.1.10 · Подтверждённые потери подготовки

13 декабря 2026 в 17:28 МСК Андрей ответил на [вопрос о потерях](https://github.com/LHONE-mf/Production-MF_V2/blob/763825f25198c5e769e1de1fee011adb1b3b160b/docs/38_PHASE_I.md#L3-L9) и утвердил «Подтверждённые потери уменьшают резерв». В сценарии 7 из упаковки 20 кг при резерве 18 кг в замес идут 16 кг, подтверждённые потери составляют 2 кг. Физически остаётся 2 кг, в этой строке резерва 0 кг. Правила возврата, освобождения остатков и превышения резерва не определялись.

[№65 принят в candidate/phase-i](https://github.com/LHONE-mf/Production-MF_V2/pull/65) · [дельта](https://github.com/LHONE-mf/Production-MF_V2/compare/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7...a4c9fdc4dac2fca15a0e9ec70efd7fd90edfdc54) · [решение](https://github.com/LHONE-mf/Production-MF_V2/blob/a4c9fdc4dac2fca15a0e9ec70efd7fd90edfdc54/docs/05_DECISION_LOG.md#c2110--подтверждённые-потери-подготовки). База №63 `5ff6e1fa04bccf973e2c742d41b51f336f45a8f7`, head `a4c9fdc4dac2fca15a0e9ec70efd7fd90edfdc54`, дерево `611ec7536d8181a19a50189297ae13a4a2a2a86e`.

| Основание | Локальная проверка |
| --- | --- |
| №36–39, №49, A4.7, A6.1 | [Сервер](https://github.com/LHONE-mf/Production-MF_V2/blob/a4c9fdc4dac2fca15a0e9ec70efd7fd90edfdc54/server/src/orders/mixing-consumption.ts#L55-L111) провёл одно движение −18 кг. Разбивка на 16 и 2 кг, причина и автор сохранены. Физический остаток 2 кг, резерв 0 кг. |
| A6.2, A6.6, E2 | [Регрессия](https://github.com/LHONE-mf/Production-MF_V2/blob/a4c9fdc4dac2fca15a0e9ec70efd7fd90edfdc54/server/src/orders/critical-start-scenario.ts#L575-L630) сверила исходный ключ, строки количеств, SHA-256, аудит и повтор квитанции. Смена причины под тем же ключом дала 409 без второго эффекта. |
| T02–T03 | Чужой оператор, пустая причина, отсутствующий или устаревший резерв, несовпадение физического остатка и превышение резерва на 10⁻¹⁸ кг не изменили учёт. Прежние полный и частичный расход без потерь, гонка и откат при сбое квитанции прошли. |

**Локально прошло.** TypeScript, изолированная PostgreSQL 15 с ролью приложения `c11_app` (27/27, без пропусков), C0 с DDL и ограничениями, deslop-please TypeScript и `git diff --check`. Схема 022 сохранена.

**GitHub, первая попытка.** [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49125717222/job/151116890826) и [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49125717192) успешны. Все пять заданий получили `4b6607bf413fb189c518736b21a197cfff2c014c` с деревом head. [Сервер и веб](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49125717192/job/151116890811) прошли 27/27, включая T02 preparation с одним движением после повтора. [Test](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49125717192/job/151116890868) прошёл установку и восстановление на новый том. [Android API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49125717192/job/151116890818) пропустил в общем прогоне четыре серверных теста. Отдельно с сервером прошли OperatorQueue и Session (2/2), MixingConsumption и ServerFlow (по два запуска 1/1). SQL прежнего режима подтвердил движения −0,4 и −0,125000000000000001 кг, остаток резерва 0,474999999999999999 кг. Это проверка совместимости без потерь.

**До исправления теста.** Сборка выявила повторные имена переменных, сценарий вынесен в отдельную функцию. Затем при использовании `startedAt` квитанции старта как времени расхода сервер вернул 400 до проверки потерь. В синтетической БД `used_at` был на 856 мкс позже сериализованного значения. Регрессия проверяет точную включительную границу PostgreSQL. Расхождение точности на границе старта остаётся отдельным вопросом, серверную проверку времени не меняли.

**Приёмка №65.** По [независимому заключению](https://chatgpt.com/local/6b1d168c-99fc-83eb-bcde-a67794c34053), переданному владельцем, согласован указанный выше head. Проверены оба родителя checkout CI, дерево и зелёные задания C0/C1. От №63 до №65 один прямой коммит. Обычный fast-forward только в candidate/phase-i подтверждён через git ls-remote и GitHub API на [a4c9fdc4dac2fca15a0e9ec70efd7fd90edfdc54](https://github.com/LHONE-mf/Production-MF_V2/commit/a4c9fdc4dac2fca15a0e9ec70efd7fd90edfdc54). №64 остался отдельной веткой, [C1 №64](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49128373780/job/151125383483) упал в MixingConsumptionTest.kt:77. Повторов CI не было.

### №65 · Отдельная локальная проверка клиентского времени через HTTPS

13 декабря 2026, сборка кандидата, один запуск на loopback с проверкой сертификата и IP. Новый изолированный PostgreSQL 15.20 без TCP, Test, 22 миграции. Роль приложения mf65_app без superuser, createdb, createrole, bypassrls и CREATE в public. Синтетическая оснастка на основе [фикстуры C1](https://github.com/LHONE-mf/Production-MF_V2/blob/a4c9fdc4dac2fca15a0e9ec70efd7fd90edfdc54/.github/checks/c216-android-queue-fixture.mjs#L24-L81) заранее подготовила сотрудников, утверждённое и выданное ПЗ на 18 кг и упаковку 20 кг. Клиент Node получил только данные входа и адрес с доверием к тестовому сертификату. Параметры запроса из БД не читались.

| Проверка №31, №36–39, №49, A6.1–2, A6.6 и E2 | Фактический результат |
| --- | --- |
| Публичные API | Регистрация и одобрение синтетического устройства, вход по challenge, профиль и очередь, назначение оператору. GET и POST critical-start, затем POST confirm вернули 200. GET mixing-inputs вернул одну допустимую строку. Склад до расхода — физически 20 кг, резерв 18 кг, доступно 2 кг. |
| Время и точные количества | startedAt 16:02:38.058 UTC. После preview (200, расчёт до потерь 4 кг, необъяснённое расхождение 0) клиент независимо снял occurredAt 16:02:38.223 UTC по своим часам, как [Android при подтверждении](https://github.com/LHONE-mf/Production-MF_V2/blob/a4c9fdc4dac2fca15a0e9ec70efd7fd90edfdc54/android/app/src/main/java/ru/productionmf/v2/MixingConsumption.kt#L140-L152). В замес `16.000`, потери `2.0`, причина «Просеивание», остаток `2.00`, единица kg. |
| Повтор и контроль | Клиент получил 201 и 201 на одинаковые тело, ключ и physicalActionId. Квитанции совпали целиком, включая автора, идентификаторы, время и исходные строки. GET inventory после каждого POST вернул 2 кг физически, 0 в резерве, 2 доступны. |
| SQL только после завершения клиента | Одно движение −18.000 кг, один применённый факт, одна запись аудита и одна сохранённая квитанция. Подтверждены хеш оригинала, связь ключа и движения, причина и автор. Сервер и кластер остановлены. |

**P2 точности startedAt остаётся открытым.** Уже в №63 [сериализация старта через Date](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/server/src/orders/critical-start.ts#L121-L128) сохраняет миллисекунды, а [граница расхода](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/server/src/orders/mixing-consumption.ts#L61-L65) проверяет точный used_at в PostgreSQL. Допуск назад не вводили. В этом прогоне время старта из ответа не подставляли в расход. Код и контракт не менялись.

**Граница проверки.** Проверен серверный HTTPS-путь с явным повтором после полученного ответа. Обрыв ответа, Android-ввод ненулевых потерь, полный T15, A8.4 и физическая приёмка этим прогоном не проверялись.

## 13 декабря 2026 · P2 · Точность публичного startedAt

[Draft №68](https://github.com/LHONE-mf/Production-MF_V2/pull/68) от принятого №67 `af73d41fc3bb9be43e003d2237ca32dbaa4a5526`. Head [f6db74f9a13f7f8d3f48e2d763368bf4de9c5d8a](https://github.com/LHONE-mf/Production-MF_V2/commit/f6db74f9a13f7f8d3f48e2d763368bf4de9c5d8a), дерево `1813087dc2aa933754d52543e564985f8b30e260`. Требуется независимое ревью. В кандидат не включено.

Для новых подтверждений время UTC берётся с микросекундами из того же UPDATE RETURNING, который фиксирует used_at. В ответе и аудите один момент. Сохраняются OpenAPI date-time и точное сравнение PostgreSQL без допуска назад. В [обработчике измерений](https://github.com/LHONE-mf/Production-MF_V2/blob/f6db74f9a13f7f8d3f48e2d763368bf4de9c5d8a/server/src/orders/mixing-measurements.ts#L84-L92) остаётся отдельный вопрос сравнения в миллисекундах JS.

T02/T03, A4.1, A6.1–2, E2.3. Публичный HTTPS, изолированная PostgreSQL и ограниченная роль. Клиент взял время из ответа старта. При старте 20:03:15.869417Z запрос на 1 мкс раньше получил 400, осталось 20/18 кг. Точная граница и повтор вернули 201, одна квитанция расхода и одно движение −18 кг, итог 2/0 кг. После смены приложения старые квитанции запуска и расхода воспроизвелись с прежними данными. Сводный хеш сохранённых квитанций, оригиналов с хешами, движений и аудита совпал. Локально 27/27 серверных тестов и deslop прошли.

[C1 №49157226898](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49157226898) прошёл, 4/4. Проверенный checkout `07bf2778c56d9bc30b2f51f2ba1675e7189f8f42` совпал по дереву с head. [Сервер 27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49157226898/job/151217486780), восстановление TEST и проверка артефактов прошли. [Первый Android](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49157226898/job/151217486558) остановился при разрешении KSP до компиляции. [Повтор только Android](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49157226898/job/151218199639) прошёл на том же дереве. API 35 подтвердил восстановление квитанции, один старт без списания, T09 для оригинала потерь и одно движение −18 кг после ручного повтора. Четыре пропуска общей группы прошли отдельно с сервером. C0 отфильтрован по путям, локально пройдены контракт и ограничения PostgreSQL. Физическая приёмка отдельно.

## 13 декабря 2026 · Приёмка теста №67

После независимого одобрения и успешного Android [№67](https://github.com/LHONE-mf/Production-MF_V2/pull/67) принят обычным fast-forward с `4e15d24450a02d6a13cab9d706b46c0a68d995b1` на [af73d41fc3bb9be43e003d2237ca32dbaa4a5526](https://github.com/LHONE-mf/Production-MF_V2/commit/af73d41fc3bb9be43e003d2237ca32dbaa4a5526). GitHub подтвердил SHA кандидата и статус merged. Дерево head и checkout `df5d1a3b53c6e184fa8eac5709ceeba1f8b1c54f` совпало — `d24f8c9d4c25633b1235495ebe4c626e9c5379c6`.

[C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49150545410) прошёл. В [первой попытке](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49150545410/job/151196191386) Gradle не разрешил KSP до компиляции. [Повтор только Android](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49150545410/job/151206059213) на том же дереве подтвердил regular 409, snapshot 200, оба ACK, неизменность оригинала Vault после смены эпохи и сотрудника, одно движение −18 кг и итог 2/0 кг. Для диагностики №64 SQL дал 1/2/1/1. C0 отфильтрован по путям. Полные T09, T15, A8.4 и физическая приёмка остаются открытыми.

## 13 декабря 2026 · T09 · Оригинал потерь в Android при смене эпохи

[Тестовый draft №67](https://github.com/LHONE-mf/Production-MF_V2/pull/67) от №66 `b881f323266345215cb0fb08356ed6944ef78b30`. Head `49c156ea52b457cbb1b6644cc0a6bd4326ed8aa6`, дерево `16b9ccb147ecb602cb2a37d2eb7633fc14594219` совпало с проверенным GitHub merge-ref `66af2512e12a10183cf93a337f6cc255cddb156c`. Только тест и оснастка. Исходная проверка до актуализации на №64.

[Android API 35 → HTTPS → изолированная PostgreSQL 15](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49147654121/job/151186986034) прошёл под ролью приложения `mf_android_app`. Между двумя запусками instrumentation [сменили sync_epoch](https://github.com/LHONE-mf/Production-MF_V2/blob/49c156ea52b457cbb1b6644cc0a6bd4326ed8aa6/.github/checks/c14-android-server.sh#L225-L255) при остановленном сервере на той же БД. Данные приложения между фазами сохранились.

| Требования | Проверено |
| --- | --- |
| A5.14–15, C0.7, C0.10(9) | Прежний курсор Room работал до смены эпохи. После перезапуска [DraftSync.refresh](https://github.com/LHONE-mf/Production-MF_V2/blob/49c156ea52b457cbb1b6644cc0a6bd4326ed8aa6/android/app/src/androidTest/java/ru/productionmf/v2/MixingConsumptionTest.kt#L325-L353) получил 409 на regular и 200 на снимок. Новый курсор отличался от старого и прошёл проверку через HTTPS. Для автора в новой эпохе подтверждены оба потока. |
| A5.17–18, A6.2/6.6 | После потери ответа 201 [сравнили SHA-256 тела и всей записи pending](https://github.com/LHONE-mf/Production-MF_V2/blob/49c156ea52b457cbb1b6644cc0a6bd4326ed8aa6/android/app/src/androidTest/java/ru/productionmf/v2/MixingConsumptionTest.kt#L149-L212), включая ключ, автора, причину и время. Хеши вычислены тестом. Оригинал в Vault совпал до и после обновления снимка и после возврата автора. Другой сотрудник не получил команду или причину. До нажатия «Повторить расход» новых POST расхода не было. |
| №36/49, сценарий 7, A6.1 | Повтор с исходными телом и ключом вернул ту же квитанцию. До и после повтора один факт, одна запись аудита и одно движение −18 кг. Из 20 кг при резерве 18 кг в замес направлено 16 кг, потери 2 кг, остаток 2 кг, резерв 0. |

[C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49147654121) прошёл с первой попытки, 4/4 задания, [сервер 27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49147654121/job/151186986306). Ошибок тестов нет. Четыре пропуска общей группы Android прошли отдельно с сервером. Локально прошли компиляция instrumentation, проверки скриптов и deslop. C0 отфильтрован по путям. Локального KVM нет.

**Граница доказательства.** Проверен один оригинал онлайн-расхода в Vault. Сохранность остальных очередей, локальных черновиков и вложений при пересборке, совмещённое восстановление БД и Android в одном прогоне, физический обрыв Wi-Fi, перезагрузка устройства и M1–M8 / L1–L4 отдельно. Полные T09, T15 и A8.4 открыты. Приёмка итогового дерева отмечена выше.

## 13 декабря 2026 · C2.1.11 · T09 · Повтор после восстановления

**Серверный повтор прошёл.** Проверен [кандидат №65](https://github.com/LHONE-mf/Production-MF_V2/commit/a4c9fdc4dac2fca15a0e9ec70efd7fd90edfdc54) с деревом `611ec7536d8181a19a50189297ae13a4a2a2a86e`. Это продолжение [проверки №63](https://github.com/LHONE-mf/Production-MF_V2/blob/763825f25198c5e769e1de1fee011adb1b3b160b/docs/38_PHASE_I.md) по [T09](https://github.com/LHONE-mf/Production-MF_V2/blob/a4c9fdc4dac2fca15a0e9ec70efd7fd90edfdc54/docs/25_C0_ACCEPTANCE_AND_DELIVERY.md#L47). Прогон локальный, без повторного C1. №64 и №66 в дерево не входят.

| Правило | Действие и результат |
| --- | --- |
| [Сценарий 7](https://github.com/LHONE-mf/Production-MF_V2/blob/a4c9fdc4dac2fca15a0e9ec70efd7fd90edfdc54/docs/01_BUSINESS_LOGIC_APPROVED_1-83.md#L502), №36, №49, A6.1 | Назначенный оператор онлайн подтвердил старт и [расход](https://github.com/LHONE-mf/Production-MF_V2/blob/a4c9fdc4dac2fca15a0e9ec70efd7fd90edfdc54/server/src/orders/mixing-consumption.ts#L78-L110) по HTTPS. Из 20 кг при резерве 18 кг в замес направлено 16 кг, потери 2 кг по причине «Просеивание». Получен HTTP 201. Время расхода зафиксировал клиент. |
| A7.4, C0.10(9) | Приложение остановлено. [Создание и проверка копии](https://github.com/LHONE-mf/Production-MF_V2/blob/a4c9fdc4dac2fca15a0e9ec70efd7fd90edfdc54/scripts/c13-server-backup.sh) прошли. В пустую БД того же изолированного PostgreSQL 15.20 выполнен `pg_restore --exit-on-error --single-transaction`. Контрольный файл совпал побайтно. По [процедуре TEST](https://github.com/LHONE-mf/Production-MF_V2/blob/a4c9fdc4dac2fca15a0e9ec70efd7fd90edfdc54/.github/checks/c14-test.sh#L137-L155) сохранён UUID установки и до запуска сменён `sync_epoch`. |
| [A5.14–15](https://github.com/LHONE-mf/Production-MF_V2/blob/a4c9fdc4dac2fca15a0e9ec70efd7fd90edfdc54/docs/23_C0_EVENT_SYNC_PROTOCOL.md#L35) | Тот же оператор заново вошёл с подписанным запросом одобренного синтетического устройства. Оба прежних курсора работали до копирования. После восстановления `critical` и `regular` вернули 409 `snapshot_required`. Клиент получил снимок 200, сверил обе части и атомарно сохранил файл снимка до двух ACK 204. Оба новых курсора дали 200 без изменений. |
| A6.2, A6.6 | Один ручной POST на восстановленном сервере с исходными путём, телом и Idempotency-Key вернул 201. Все 22 поля квитанции совпали, включая UUID события и движения, автора и время. HTTPS-чтение склада до повтора и после него показало физически 2 кг, резерв 0 кг, доступно 2 кг. |

**SQL до копирования, после восстановления и после повтора.** Один факт `applied`, одно движение −18 кг, одна квитанция и одна запись аудита расхода. Вариантов и конфликтов нет. Сверены ключ, автор, устройство, причина, версия, запуск, исходная партия, упаковка и физическое действие. SHA-256 исходного события совпал с хешем в БД на всех трёх этапах — `fad5c1c328066b10bdd744ac3f3cc8cf8aec41ad56ec2a6f434245e222677eb9`. Выгрузки восьми связанных строк в JSONB совпали побайтно, SHA-256 `f2c7028e6b9ae11dc33f49b319c44cd16dc6409151dfd4e31f0f042a802bbffa`.

Приложение работало под `mf09_app` без привилегий администратора и создания объектов. Владелец изолированной БД выполнял подготовку, восстановление и контроль закрытого аудита. HTTPS ограничен loopback, сертификат проверен. Первоначальную настройку исключили из результата из-за отсутствовавшей веб-сборки и пересечения двух запусков с 409. После сборки на том же SHA использована новая БД с одним устройством. Кластер остановлен.

**Граница серверной проверки.** Для оригинала потерь при обновлении снимка Android см. №67 выше. Контрольный файл не доказывает восстановление вложений устройства. Полный T15 и A8.4, физическая приёмка, производственный откат A8.5 и разрешение на пилот остаются открытыми.

## 13 декабря 2026 · C2.1.11 · Сохранность расхода при восстановлении Test

**[A8.4](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/docs/05_DECISION_LOG.md#L191) открыта.** На [№63](https://github.com/LHONE-mf/Production-MF_V2/pull/63) проверена часть [T09, C3](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/docs/25_C0_ACCEPTANCE_AND_DELIVERY.md#L47) в поддержку [T15](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/docs/25_C0_ACCEPTANCE_AND_DELIVERY.md#L53-L55). Кандидат `5ff6e1fa04bccf973e2c742d41b51f336f45a8f7`, дерево `e37a161a5c2d4c897ed0230de92588223ca6d361`. C1 повторно не запускали.

| Уже прошло в C1 №63 | Что именно подтверждено |
| --- | --- |
| [Сервер 27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49107275632/job/151058671957) · [C1.3](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/.github/workflows/c1-1-foundation.yml#L102-L125) | Дамп в пустую БД, побайтовое сравнение внешнего тестового файла, наличие проверенного архива устройства, SHA-256 вложения и четыре решения качества. Повреждение tar обнаружено. [Восстановление личного архива и доказательство устройства](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/server/src/foundation.test.ts#L348-L524) проверены отдельно. |
| [Изолированный Test](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49107275632/job/151058671747) · [C1.4](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/.github/checks/c14-test.sh#L137-L155) | После остановки приложения копия развёрнута на новом томе. Скрипт явно сменил `sync_epoch`. UUID установки и черновик по HTTPS сохранились, после повтора осталось одно событие и одно изменение. |
| [Android API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49107275632/job/151061728459) | Успешный прогон эмулятора выполнен отдельно от переключения на восстановленный сервер. История предыдущих сбоев сохранена ниже в записи №63. |

**Дополнительная локальная сверка прошла.** Использована остановленная после тестов №63 синтетическая БД Test PostgreSQL 15 с 22 миграциями. Только локальный сокет, без приложения и конкурентной записи. [Штатный скрипт](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/scripts/c13-server-backup.sh#L1-L40) `create` и `verify`, сравнение контрольного файла, затем `pg_restore --exit-on-error --single-transaction` в пустую БД. Владелец БД выполнил восстановление и контроль таблиц, включая закрытый аудит. Связи расхода проверены чтением под ограниченной ролью `c11_app`.

До и после совпали числа строк и SHA-256 по отсортированным JSONB-строкам 20 таблиц, включая оригиналы, варианты, квитанции, файлы, архивы, аудит и склад. SHA-256 обоих сводных файлов с результатами сверки `c677422dae82fdafed52315c4e7db923e80fbc788ab02e753b76336205f87a86`. Пять событий расхода в статусе `applied`, пять движений и пять связанных записей аудита. Проверены хеши оригиналов, UUID, автор, устройство, версия ПЗ, запуск, резерв, партия, упаковка, точные количества и соответствие исходной квитанции 201.

| [Сценарий №63](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/server/src/orders/critical-start-scenario.ts#L422-L560) | Движений | Расход, кг | Физический остаток, кг | Резерв, кг |
| --- | ---: | ---: | ---: | ---: |
| T03-10, два замеса | 2 | 9,25 | 0,75 | 0,75 |
| T02-partial, один замес | 3 | 4 | 6 | 0 |

**Граница проверки №63.** В этом прогоне расход повторно не отправляли. Серверный повтор проверен выше на №65. Для T09 остаётся проверка сохранности локальных оригиналов при обновлении снимка. Для T15 нужен единый маршрут от ПЗ через выдачу, резерв, замес, результат, потери и остатки до передачи, отдельной приёмки и качества с T01–T07 и T10–T14 в том же испытании. Обязательны обрыв Wi-Fi и восстановление синхронизации, зависимости, конфликты, права, блокировки, авторство, двунаправленная прослеживаемость, исходные файлы и отсутствие дублей. Отчёт и устранение замечаний передаются начальнику производства для отдельного решения по пилоту.

**Физически не проверено.** [M1–M8 и L1–L4](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/docs/30_C1_4_TEST_READINESS.md#L118-L136) остаются открыты. В M8 после переключения телефон должен получить на старый курсор `409 snapshot_required`, восстановить проекцию и сохранить очередь и архив. L4 повторяет M8 со вторым диском. Для L2 и [T16](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/docs/25_C0_ACCEPTANCE_AND_DELIVERY.md#L54) нужна замена телефона после частичной передачи, отзыв и инцидент, восстановление владельцем без старого Keystore, обрыв и повтор на одобренном устройстве, учёт непереданных записей как недостающих. [A8.5](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/docs/05_DECISION_LOG.md#L193) и T17 отдельно. Производственный откат не проверялся.

## 13 декабря 2026 · ServerFlowTest · [черновик №64](https://github.com/LHONE-mf/Production-MF_V2/pull/64)

**P2 · требуется повторное независимое ревью.** [Правка](https://github.com/LHONE-mf/Production-MF_V2/compare/433e2daa003fbfcb4efa84c4c79a3336cb9190e1...384ed2a2156059126e5ae962878873ebd83a4908) меняет только [ServerFlowTest.kt](https://github.com/LHONE-mf/Production-MF_V2/blob/384ed2a2156059126e5ae962878873ebd83a4908/android/app/src/androidTest/java/ru/productionmf/v2/ServerFlowTest.kt#L254-L340). База №63 `5ff6e1fa04bccf973e2c742d41b51f336f45a8f7`, head `384ed2a2156059126e5ae962878873ebd83a4908`. Дерево head и всех четырёх заданий checkout `06f7b4081f42dd94bac1cb09f3f42a229be33d01` совпало, `e39be338d935e121bbbef12b863e4fccc8898fd9`.

№31, A5.4 и A5.17–19. После доставки тест сравнивает оригинал без вывода содержимого и сразу получает физический снимок. После ОТК сразу получает снимок доступности. Тестовый callback changed удалён. Дополнительные чтения Room и GET выполняются только после каждого снимка. Ожиданий, опросов и повторов не добавлено. [SQL и передача статуса Gradle](https://github.com/LHONE-mf/Production-MF_V2/blob/384ed2a2156059126e5ae962878873ebd83a4908/.github/checks/c14-android-server.sh#L71-L85) без изменений.

**Целевой метод прошёл один раз.** [Android API 35, журнал](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49128373780/job/151125383483), строки 1154–1161 полного лога, HTTPS, изолированная синтетическая PostgreSQL 15, приложение mf_android_app. Очередь посещена, retryAnyQueue=false. Для §26.2 и A6.1–2 SQL подтвердил одно событие, два движения и по одной записи аудита received и applied.

| Снимок, UTC | Строгая проверка сохранённого ответа | Позднее наблюдение postSnapshot |
| --- | --- | --- |
| 15:39:11.755 до ОТК | Физически [1.5, 2], доступно [0, 0], incoming_pending, два движения исходного события и действия | Room received/applied, без причины отказа, GET applied |
| 15:39:13.943 после ОТК | Доступно [1.5, 2], два движения исходного события и действия | Room received/applied, без причины отказа, GET applied |

Состояние квитанции на момент каждого снимка неизвестно. Причина старых пустых списков не установлена.

**[C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49128373780) упал, попытка 1.** В [Android](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49128373780/job/151125383483) после успешных OperatorQueue/Session и полного расхода SQL подтвердил у соседней упаковки 1,6 кг и резерв 0,6 кг. При отдельном запуске частичного расхода [MixingConsumptionTest.kt:77](https://github.com/LHONE-mf/Production-MF_V2/blob/384ed2a2156059126e5ae962878873ebd83a4908/android/app/src/androidTest/java/ru/productionmf/v2/MixingConsumptionTest.kt#L75-L81) не нашёл «Android mix B · 0.6 kg» до ввода количества. В списке видимых элементов были параметры запуска и очередь участка. Код выхода 1. [Последующая SQL-сверка частичного расхода и rollback Room](https://github.com/LHONE-mf/Production-MF_V2/blob/384ed2a2156059126e5ae962878873ebd83a4908/.github/checks/c14-android-server.sh#L228-L237) не выполнены. Связь с P2 не установлена. Повтор CI не запускали.

[Сервер и веб](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49128373780/job/151125383432) 27/27, [установка Test и восстановление](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49128373780/job/151125383188) и проверка артефактов прошли. GitHub C0 отфильтрован по путям. Локально прошли compileDebugAndroidTestKotlin, проверка порядка, bash -n и git diff --check. Для Kotlin выполнена ручная сверка по deslop-please. KVM локально недоступен. Физическая приёмка и A8.4 открыты. Интеграции нет.

### До правки P2 · исторический прогон с дополнительными чтениями перед снимками

[Дельта](https://github.com/LHONE-mf/Production-MF_V2/compare/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7...433e2daa003fbfcb4efa84c4c79a3336cb9190e1) от кандидата №63 `5ff6e1fa04bccf973e2c742d41b51f336f45a8f7` до `433e2daa003fbfcb4efa84c4c79a3336cb9190e1` получила замечание P2 о сдвиге точек наблюдения. Дерево head и checkout `1f2a895270f3cb7662aa63e1c60142376c3365c7` совпало, `7d9261e558f7568d695bfe245639b401d9bc9be2`. Изменены только instrumentation и тестовая оснастка. Дополнительных отправок, ожиданий, повторов или изменений TLS нет.

**Один целевой прогон** метода `enrollSignInAndRecoverOfflineDraftOnTestServer` в [Android API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49116101701/job/151086605598) штатного автоматического [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49116101701), попытка 1, success. HTTPS, синтетическая PostgreSQL 15, роль приложения mf_android_app. Локально KVM отсутствует, прошли компиляция instrumentation и bash -n. GitHub C0 отфильтрован по путям. [Сервер](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49116101701/job/151086605424) 27/27 без пропусков, deslop-please TypeScript прошёл. Для Kotlin и shell выполнена ручная проверка по deslop-please.

| Этап | Наблюдение |
| --- | --- |
| №31, A5.4 и A5.17–19 · закрытая очередь | До доставки Room queued/pending. Callback зафиксировал received/received и затем received/applied. Очередь автора посещена, retryAnyQueue=false. После доставки received/applied, причины отказа нет. |
| Физическое количество | GET квитанции того же события через канал автора вернул applied. Снимок 13:40:13.576 UTC, 2 позиции, физически [1.5, 2], доступно [0, 0]. |
| Доступное количество | Room received/applied, GET квитанции applied. Снимок 13:40:15.747 UTC, 2 позиции, доступно [1.5, 2]. |
| §26.2, A6.1–2 · однократность | Оба снимка содержат ровно два движения того же события и физического действия. SQL до загрузки следующей фикстуры подтвердил одно событие поступления, два движения, по одной записи аудита received и applied. |

Промежуточный received зафиксирован в Room и аудите. Оба GET выполнены уже после применения. Снимок между этими стадиями на Android не запрашивали. В диагностике нет токенов, тел или идентификаторов. Причина старых сбоев не установлена. При следующем естественном сбое сопоставить строки `inbound` и `Inbound SQL` той же попытки с отметкой physical либо available. Отдельный повтор не запускался. Физические устройства, полный перезапуск, A8.4 и производственный откат A8.5 остаются открытыми.

## 13 декабря 2026 · ServerFlowTest после возврата Wi-Fi · причина открыта

[Прогон 47952917136](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47952917136/job/147095402724) и [прогон 49107275632](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49107275632/job/151059200172) показали `expected:<[1.5, 2]> but was:<[]>`. На проверенных head 97d37ff и 5ff6e1f файл теста совпал, blob `c455a1ba3a09c197440eea05cba449b0e9cd33a5`. В выводе Gradle остался только кадр Assert.fail. Одинаковое ожидание есть [для физического количества](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/android/app/src/androidTest/java/ru/productionmf/v2/ServerFlowTest.kt#L261-L268) и [позже для доступного](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/android/app/src/androidTest/java/ru/productionmf/v2/ServerFlowTest.kt#L286-L289). В обоих запусках отсутствуют артефакты с XML теста, состоянием Room и журналом обработки события. Зелёный повтор причину не устанавливает.

**Трассировка №31, §26.2, A5.4, A5.17–19, A6.1–2.** [Проверки после восстановления сети](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/android/app/src/androidTest/java/ru/productionmf/v2/ServerFlowTest.kt#L239-L264) устанавливают доступность среды и загрузку профиля следующего сотрудника. Они не подтверждают поступление из закрытой очереди кладовщика. [deliverClosedQueues](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/android/app/src/main/java/ru/productionmf/v2/QueueDelivery.kt#L142-L173) возвращает признак необходимости повтора при исключении или незавершённых записях. Worker учитывает его, тест игнорирует. Это общий признак для нескольких очередей. Проверка сохранности подписанного оригинала не устанавливает статус применения. [pushDraftOriginals](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/android/app/src/main/java/ru/productionmf/v2/QueueDelivery.kt#L95-L136) сохраняет квитанцию и при received передаёт тот же оригинал ещё раз. [Сервер](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/server/src/sync/drafts.ts#L333-L381) сначала сохраняет полученное событие, затем обрабатывает его при повторной передаче или [фоновой обработке](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/server/src/sync/drafts.ts#L286-L315). [Office](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/android/app/src/androidTest/java/ru/productionmf/v2/ServerFlowTest.kt#L474-L501) отдельно запрашивает [снимок из БД](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/server/src/inventory.ts#L465-L483) в сеансе начальника.

**Локальный эксперимент на 5ff6e1f.** Временная проверка через Fastify inject на свежей синтетической PostgreSQL 15 с ролью приложения c11_app. Использованы [фикстура и подписанное поступление v2](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/server/src/foundation.test.ts#L852-L870), две упаковки 1,5 и 2, канал закрытой очереди. Без фонового обработчика между шагами. На каждом шаге сверены GET квитанции и GET снимка по данной партии и событию.

| Шаг | Статус события | Физические количества | Движения |
| --- | --- | --- | --- |
| До POST | 404 | [] | 0 |
| Первый POST, 202 | received | [] | 0 |
| Второй POST того же оригинала, 200 | applied | [1.5, 2] | 2 |

Два разных состояния дали одинаковый пустой снимок. В опыте после applied позиции видны сразу. Это серверный эксперимент без эмулятора и сетевого переключения. Он не устанавливает состояние двух упавших запусков. Локально KVM недоступен. Полный CI повторно не запускался.

**План до №64.** Точка диагностики находится [между доставкой и чтением снимка](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/android/app/src/androidTest/java/ru/productionmf/v2/ServerFlowTest.kt#L253-L264). При следующем обоснованном прогоне различить два assert по названию этапа. Для одного синтетического eventId снять до и после доставки delivery, processing и reasonCode из outbox, признак посещения нужной очереди, результат retry и класс ошибки, если она была. Сопоставить со [статусом серверной квитанции](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/server/src/sync/drafts.ts#L459-L476) через канал автора, asOf и числом движений по событию в том же снимке. В журнал выводить только стадии, статусы и счётчики, без оригиналов, токенов и идентификаторов. Не добавлять ожиданий или повторов для получения нужного результата. Код приложения и теста не менялся.

## 13 декабря 2026 · C2.1.10 · Два замеса на одной упаковке · [№63 принят](https://github.com/LHONE-mf/Production-MF_V2/pull/63)

[Дельта](https://github.com/LHONE-mf/Production-MF_V2/compare/d65bf85c159a47e7cff86145d5d978c186de7b55...5ff6e1fa04bccf973e2c742d41b51f336f45a8f7) от кандидата №62 `d65bf85c159a47e7cff86145d5d978c186de7b55` до `5ff6e1fa04bccf973e2c742d41b51f336f45a8f7` одобрена независимым точечным ревью только как последовательная серверная проверка двух замесов с одной упаковкой. После сверки базы, head, дерева и C1 выполнен обычный fast-forward только в `candidate/phase-i`. GitHub подтвердил merged и удалённый SHA `5ff6e1fa04bccf973e2c742d41b51f336f45a8f7`. Дерево head и checkout CI `546056bc579cb4b1bdec24554e387c1c6adde8c9` совпало, `e37a161a5c2d4c897ed0230de92588223ca6d361`. Изменён только серверный тест. Контракт, клиенты, схема и правила учёта сохранены.

**T02/T03 · №36–39, 49, A6.1, A6.2, A6.6.** Два подтверждённых старта делят одну упаковку 10 кг между резервами 8 и 2 кг. Предрасчёт второго замеса для расхода 1,250 кг согласован с наблюдением 8,750 кг. После расхода первым замесом 8 кг второй резерв прежний, но физическое наблюдение устарело. Сервер вернул 409 без изменения движений, остатков, резервов, фактов, аудита проведения и квитанций. После новой сверки второй замес израсходовал 1,250 кг. В упаковке и во втором резерве осталось по 0,75 кг. Повторы обоих ключей вернули исходные квитанции. Проверены два движения, два факта, сохранность первого оригинала и его хеша.

**Прошло.** Локально сборка сервера, deslop-please TypeScript, 27/27 без пропусков с ограниченной ролью c11_app в изолированных синтетических БД PostgreSQL 15, C0 (104 операции, 6 примеров, 18 проверок схем, 83 строки, DDL и ограничения). GitHub C0 отфильтрован по путям. [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49107275632) завершён успешно. [Сервер и веб](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49107275632/job/151058671957) прошли 27/27, включая T02 shared package. Установка TEST и проверка артефактов прошли.

**Попытки Android на том же дереве.** Повторялась только упавшая задача.

1. [До компиляции](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49107275632/job/151058672006) не разрешился KSP. POM, JAR и module из Maven Central вернули 200 и совпали с кэшем Gradle.
2. [ServerFlowTest](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49107275632/job/151059200172) получил пустой список вместо `[1.5, 2]` после возврата Wi-Fi. [Тест](https://github.com/LHONE-mf/Production-MF_V2/blob/5ff6e1fa04bccf973e2c742d41b51f336f45a8f7/android/app/src/androidTest/java/ru/productionmf/v2/ServerFlowTest.kt#L253-L264) не проверяет признак необходимости повтора доставки. Точная причина не установлена. Такой же [предыдущий случай](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47952917136/job/147095402724) был до №62.
3. [Проверка воспроизводимости API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49107275632/job/151061728459) прошла без изменения кода. Четыре пропуска из 24 в общей группе выполнены отдельно с сервером. OperatorQueue/Session 2/2, Chromium HTTPS, оба режима расхода и SQL, два этапа проверки очереди при откате прошли. Сбой второй попытки остаётся открытым для диагностики.

Физические M1–M8 / L1–L4, полный перезапуск, интеграционный Test A8.4 и производственный откат A8.5 остаются открытыми. Ненулевые потери не проводились.

## 13 декабря 2026 · C2.1.10 · Android · [№62 принят](https://github.com/LHONE-mf/Production-MF_V2/pull/62)

[Дельта](https://github.com/LHONE-mf/Production-MF_V2/compare/7d72165ce809b16ccb9bef91e97de9985e8d42d7...d65bf85c159a47e7cff86145d5d978c186de7b55) от кандидата №61 `7d72165ce809b16ccb9bef91e97de9985e8d42d7` до `d65bf85c159a47e7cff86145d5d978c186de7b55` одобрена независимым ревью только для Android-расхода по массе без потерь. Дерево head и checkout CI `29caddfc42306877b44f447bae19cc67dbdb4207` совпало, `2a76984caefe7b2da55f24151be1f1c95872d74f`. После проверки базы, head, C1 и дерева выполнен обычный fast-forward только в `candidate/phase-i`. GitHub подтвердил merged и удалённый SHA `d65bf85c159a47e7cff86145d5d978c186de7b55`.

**Прошло.** [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49100165104) завершён успешно. [Сервер и веб](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49100165104/job/151036217447) прошли 27/27 без пропусков, включая T02 и deslop-please для TS/JS. Установка TEST и политика артефактов прошли. Локально на финальном дереве прошли C0 (104 операции, 6 примеров, 18 проверок схем, 83 строки, PostgreSQL DDL и ограничения) и компиляция instrumentation. GitHub C0 пропущен фильтром путей. Локальные JVM 8/8 на ab28d26, затем изменён только instrumentation-тест. Для Kotlin применены правила deslop вручную и штатные проверки Gradle.

[API 35 → HTTPS → синтетическая PostgreSQL](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49100165104/job/151036629616), приложение под ограниченной ролью mf_android_app. Четыре пропуска из 24 в общей группе выполнены отдельно с сервером. OperatorQueue/Session 2/2, Chromium HTTPS, оба режима расхода по 1/1, два этапа проверки очереди при откате по 1/1.

| Проверка | Основание | Подтверждено |
| --- | --- | --- |
| Полный режим №60 | №36, 49, A6.1 | Без expectedReservedRemaining. Одно движение −0,4 кг. Первая строка исчерпана, соседняя 1,6 кг с резервом 0,6 кг. |
| Частичный расход массы | №36–39, 49, §§9.3 и 26.2, A6.1, E2 | Предрасчёт без записи. После явного подтверждения одно дополнительное движение −0,125000000000000001 кг. Физически 1,474999999999999999 кг, резерв 0,474999999999999999 кг, доступен 1 кг. Сверены автор, факт и аудит. |
| Потеря ответа после commit в обоих режимах | A5.17–19, A6.2, T02 | Пересоздание экрана, недоступность оригинала другому сотруднику, возврат автора, ручной повтор с идентичными ключом и телом, включая время и для части исходный резерв 0,6 кг. Возвращена та же квитанция. |
| Устаревший резерв | A5.4, A6.1, A6.6 | Отдельная синтетическая команда из Vault с прежним резервом и корректным физическим остатком получила 409. Оригинал и причина в истории автора. После пересоздания нет повтора и дополнительного движения. |

**Сбои.** [Первый прогон](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49099087556/job/151032830300) на `ab28d26a0ad9ed27ec317b05fcb85b20f6eb07f2` остановился на форме входа при возврате автора полного расхода. Частичный режим не запускался. Причина по логу не установлена. Тест теперь ждёт завершения выхода, обработки ввода и перехода на главный экран. [Первая попытка Android финального SHA](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49100165104/job/151036217710) остановилась до компиляции на разрешении KSP. POM, JAR и module из Maven Central вернули HTTP 200 и совпали с кэшем Gradle. Повторена только задача Android, без изменений зависимости или TLS.

**Открыто.** Локально KVM недоступен. Полный перезапуск, физическая приёмка M1–M8 / L1–L4 и производственный откат A8.5 не доказаны. Отдельный Test A8.4 требует проверки потери Wi-Fi и повтора, зависимостей и конфликтов, качества и прав, изоляции сотрудников, сохранности событий и файлов, однократного списания. Выпуск не разрешён. Сервер, схемы и правила освобождения резерва не менялись.

## 13 декабря 2026 · C2.1.10 · Частичный расход без потерь · [№61 принят](https://github.com/LHONE-mf/Production-MF_V2/pull/61)

База до приёмки `c19c4bcdc9605515a78d5c52a0d680f1585c49b2`. [Дельта](https://github.com/LHONE-mf/Production-MF_V2/compare/c19c4bcdc9605515a78d5c52a0d680f1585c49b2...7d72165ce809b16ccb9bef91e97de9985e8d42d7) до `7d72165ce809b16ccb9bef91e97de9985e8d42d7` одобрена независимым ревью в границах серверного расхода по массе без потерь. После сверки C0, C1 и дерева выполнен обычный fast-forward только в `candidate/phase-i`. GitHub подтвердил merged и SHA кандидата `7d72165ce809b16ccb9bef91e97de9985e8d42d7`. Дерево head и checkout CI `4c4266947c62dc81fdb889e458cce4eed651098d` совпало, `cafd46c177f722ea667941c91c0ae59b557668bf`.

**Основание.** [Пример протокола C0](https://github.com/LHONE-mf/Production-MF_V2/blob/c19c4bcdc9605515a78d5c52a0d680f1585c49b2/docs/23_C0_EVENT_SYNC_PROTOCOL.md#L51), №36–39 и 49, §§9.3 и 26.2, A6.1, A6.2, A6.6 и E2. Из 10 кг при резерве 4 кг расходуем 3 кг. В той же упаковке остаётся 7 кг, из них 1 кг в резерве, доступно по-прежнему 6 кг. Автоматического освобождения резерва нет.

**Контракт.** Для частичного расхода одной строки клиент передаёт в POST необязательное поле `expectedReservedRemaining` из последнего чтения строки. Сервер сверяет резерв, исходную единицу массы и наблюдаемый физический остаток в транзакции проведения. Квитанция сохраняет остаток резерва на момент действия. Без поля действует сценарий №60 для всего остатка строки. Схема БД и Android не менялись.

- Локально прошли C0, deslop-please, сборка сервера и 27/27 тестов без пропусков на изолированной PostgreSQL 15 с ограниченной ролью приложения. В GitHub прошли [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49093496399), [server-web 27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49093496375/job/151015093302), установка TEST и проверка артефактов.
- T02 на синтетике подтвердил откат при устаревшем резерве, отказ при потерях, превышении и другой единице. Параллельный повтор одного ключа вернул одну и ту же квитанцию. При гонке разных действий с точностью до 18 знаков получены 201 и 409. После расхода остатка по старому контракту исходная квитанция воспроизводится. Всего три авторских факта и три движения на −4 кг.
- [Первая попытка Android](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49093496375/job/151015093369) остановилась до компиляции при разрешении KSP 2.1.10-1.0.31. HTTP-причина в логе отсутствует. Дерево Android совпало с №60, SHA-256 POM, JAR и module из Maven Central совпали с кэшем Gradle. Повторена только упавшая задача. [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49093496375) зелёный.
- [Android API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49093496375/job/151016020205) прошёл. Из 24 тестов общей группы 4 пропущены там и выполнены отдельно с сервером. OperatorQueue/Session 2/2, Chromium HTTPS, расход №60 1/1, два этапа проверки очереди при откате по 1/1. SQL подтвердил одно движение −0,4 кг, нулевые остаток и резерв первой позиции, соседнюю позицию 1,6 кг с резервом 0,6 кг.

Частичный расход проверен на сервере. Android-ввод части, потери, закрытие, выпуск и ОТК вне среза. Полный перезапуск, физические M1–M8 / L1–L4, Test A8.4 и производственный откат A8.5 остаются открытыми.

## 13 декабря 2026 · Кандидат №60

Повторное независимое ревью Business закрыло P2 и одобрило [№60](https://github.com/LHONE-mf/Production-MF_V2/pull/60) на `c19c4bcdc9605515a78d5c52a0d680f1585c49b2` поверх `3e9cd7fee2840485ce4706f3e1d4a5f906d53518`. Проверены [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49087897646), [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49087897674) и совпадение дерева `d6bad74ad321a8a6e485c7397ee05467d05e02e9` у head и checkout `6706edf0ed815c82eb33ef1af7297e796f3590fa`. Обычный fast-forward выполнен только в `candidate/phase-i`. GitHub подтвердил SHA и merged.

Пересоздание экрана и повторный вход проверены на эмуляторе. Полный перезапуск процесса или устройства, физическая приёмка M1–M8 / L1–L4, Test A8.4 и производственный откат с новыми фактами по A8.5 остаются открытыми.

## 13 декабря 2026 · P2 истории отказов Android · [№60](https://github.com/LHONE-mf/Production-MF_V2/pull/60)

**История проверки.** Выполнена независимая проверка [дельты](https://github.com/LHONE-mf/Production-MF_V2/compare/7abc08b07c4ad09e3fb7dfe61c59ac3149cb8ec9...c19c4bcdc9605515a78d5c52a0d680f1585c49b2) от `7abc08b07c4ad09e3fb7dfe61c59ac3149cb8ec9` до `c19c4bcdc9605515a78d5c52a0d680f1585c49b2`. До принятия №60 кандидат и база были на `3e9cd7fee2840485ce4706f3e1d4a5f906d53518`. Все задания CI использовали checkout `6706edf0ed815c82eb33ef1af7297e796f3590fa`. Дерево checkout совпало с head, `d6bad74ad321a8a6e485c7397ee05467d05e02e9`.

**Причина.** При 400/409 приложение сохраняло отклонённую команду в Vault, но после закрытия экранной ошибки читало только ожидающую команду. Теперь оператор открывает отдельную историю без отправки и правки. Подтверждение среды, текущей сессии, назначения, начатой операции и версии ПЗ обязательно даже при исчерпанной строке. Vault разделяет серверные среды, организации, устройства, авторов и операции. Версия сверяется в записи и в исходном теле. Формат хранения и серверный контракт не менялись.

| Проверка | Правила | Исполнено на API 35 |
| --- | --- | --- |
| Отказ и сохранность | №49, A5.4, A6.2, E2.3 | Синтетические сохранённые команды вручную отправлены через приложение. Реальный HTTPS-сервер вернул 409 для исчерпанной строки и 400 для времени до старта. Проверены ключи, тела, автор, причины и отсутствие pending. |
| Пересоздание и вход | A5.17–A5.18, A7.2 | После пересоздания экрана и возврата автора видны обе сводки с первым временем и причинами. Для последней записи раскрыты и сверены ключ и тело. У другого сотрудника нет доступа к истории, времени и причинам. Чтение не изменило Vault. |
| Повтор и остатки | T02/T03, A6.1, A6.6 | Сохранена проверка потери первого 201 после commit и получения исходной квитанции. Всего четыре POST расхода, включая ручной повтор и две отклонённые команды. История не добавила POST. SQL подтвердил одно движение −0,4 кг, нулевые остатки первой строки, 1,6 кг и резерв 0,6 кг у соседней. |

**Проверки.** [C0 49087897646](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49087897646) и [C1 49087897674](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49087897674) прошли без падений. [Сервер и веб](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49087897674/job/150997541910) прошли, включая deslop и 27/27. Изолированная установка, восстановление и политика артефактов прошли. В [Android](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49087897674/job/150997541977) прошли 20 основных тестов. Четыре пропуска общей группы выполнены отдельно с параметрами стенда. Очередь и смена сессии 2/2, расширенный MixingConsumptionTest 1/1 на синтетической PostgreSQL 15 с ограниченной ролью, обе фазы отката очереди по 1/1. Локально прошли C0, компиляция Kotlin и instrumentation, 8/8 JVM и deslop-please для TypeScript. Kotlin проверен вручную по архитектурным правилам. Локально нет KVM. Отдельная смена сервера или версии ПЗ на устройстве не имитировалась. Физическая приёмка M1–M8 / L1–L4 и Test A8.4 открыты.

## 13 декабря 2026 · C2.1.10 до P2 · [Android-расход №60](https://github.com/LHONE-mf/Production-MF_V2/pull/60)

**Точка продолжения.** Исходный head перед замечанием P2. База и кандидат `3e9cd7fee2840485ce4706f3e1d4a5f906d53518` (№59). Ветка `feat/c2-1-10-android-consumption`, head `7abc08b07c4ad09e3fb7dfe61c59ac3149cb8ec9`. Все задания CI использовали checkout `59b3bed1de634afbfd0b9e5760c2f9aea0e86245`. Его дерево `6c3b257ec41e826272ed3f03050db84aabb36b5a` совпало с head. №60 в кандидат не включён.

| Сценарий | Правила | Что подтверждено |
| --- | --- | --- |
| Старт и предварительная сверка | №49, A4.5, A6.1, E2, T03 | До расхода в БД 2 кг, резерв 1 кг, списаний нет. Оператор выбирает упаковку, вводит остаток и подтверждает отсутствие потерь. После расчёта нет POST проведения или сохранённой команды. |
| Явное проведение и потеря ответа | №49, A5.2–A5.4, A6.2, A6.6, T02 | Сервер перепроверяет условия при проведении. Тестовый HTTPS-прокси обрывает ответ после получения 201. До квитанции нет успеха. После пересоздания экрана и смены сотрудника ручной повтор совпал по ключу, адресу и телу, включая первое время и ID действия. Все поля квитанции совпали. |
| Изоляция | A5.17–A5.18, A7.2 | Для оператора Б нет команды в Vault, кнопки повтора и времени оригинала на экране. Возврат автора сам по себе не отправляет POST. Проверка доступа к начатой операции позволяет повторить команду после исчерпания строки. |
| Склад после повтора | №49, A6.1, T02 | SQL подтвердил один факт, одну запись аудита применения и одно движение −0,4 кг. Первая упаковка и её резерв обнулились. Во второй осталось 1,6 кг, включая прежние 0,6 кг резерва. При повторном чтении доступна соседняя строка. |

**Проверки.** [C0 49082869749](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49082869749) прошёл, 104 операции, 6 примеров, 18 проверок схем, 83 строки трассировки и SQL. [C1 49082869709](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49082869709) прошёл без падений. [Сервер и веб](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49082869709/job/150981620517) прошли, включая deslop и 27/27 с T02. Изолированная установка, восстановление и политика артефактов прошли. Локально прошли C0, компиляция Kotlin приложения и instrumentation, 8/8 JVM, синтаксис Bash и Node, deslop-please для TypeScript. Для Kotlin выполнена ручная сверка структуры.

**[Android API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49082869709/job/150981620306).** В основной группе 20 прошли, четыре сценария пропущены без специальных параметров. Все четыре исполнены отдельно на синтетике. Очередь и смена сессии 2/2, затем Chromium HTTPS, затем `MixingConsumptionTest.explicitPostingRecoversOnlyForItsAuthor` 1/1 с реальным сервером и изолированной PostgreSQL 15 (приложение под `mf_android_app`), затем обе фазы отката очереди по 1/1. Локально нет KVM.

**Открыто.** Физическая приёмка M1–M8 / L1–L4 и Test A8.4 отдельно, включая физическую потерю Wi-Fi, зависимости и конфликты, ограничения качества и прав, смену пользователя, сохранность событий и файлов, однократное списание. Проверена потеря HTTP-ответа после commit на эмуляторе. Производственный откат с новыми фактами не доказан, граница A8.5 ниже. Реализован только онлайн-расход всего остатка одной строки без потерь. Частичный расход строки, ненулевые потери, офлайн-проведение, закрытие, выпуск и ОТК вне среза.

## 13 декабря 2026 · Кандидат №59

Независимое повторное ревью Business закрыло P2 и одобрило [№59](https://github.com/LHONE-mf/Production-MF_V2/pull/59) на `3e9cd7fee2840485ce4706f3e1d4a5f906d53518`. Проверены предок `103abd50ab0ed4f43e14f6ef710358bd16b1921a`, [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49077350711), [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49077350700) и общее дерево `43737bf2d0f5da513a9113264828016ae86b6898` у head и checkout `210828fe33c8ec0f0e8a4152ad84e4aaa021cbe3`. Выполнен обычный fast-forward только в `candidate/phase-i`. GitHub подтвердил SHA и merged.

## 13 декабря 2026 · [№59](https://github.com/LHONE-mf/Production-MF_V2/pull/59) · P2 истории конфликтов T02

**Статус.** На независимую проверку передавалась версия [дельты](https://github.com/LHONE-mf/Production-MF_V2/compare/e5486c47a81faeddb0352cb9fe49d6186c1ad642...3e9cd7fee2840485ce4706f3e1d4a5f906d53518) от `e5486c47a81faeddb0352cb9fe49d6186c1ad642` до `3e9cd7fee2840485ce4706f3e1d4a5f906d53518`. На момент проверки кандидат и база №59 были на №58 `103abd50ab0ed4f43e14f6ef710358bd16b1921a`. Дерево head и проверочного коммита GitHub `210828fe33c8ec0f0e8a4152ad84e4aaa021cbe3` совпало, `43737bf2d0f5da513a9113264828016ae86b6898`.

**Причина и исправление.** После первого отказа по физическому действию обработчик повторного конфликта искал идентификатор события в публичной 409-квитанции. В ней есть только код и сообщение. Теперь связь с исходным событием восстанавливается из сохранённых вариантов по организации, типу, подтверждённым сотруднику и устройству и ключу команды. При отсутствии однозначной связи транзакция прерывается. Публичный ответ, схема 022, общий обработчик команд и Android не менялись.

| Проверка | Основание | Результат |
| --- | --- | --- |
| Изменение данных и идентификатора действия под ранее отклонённым ключом | №40, A6.2, A6.6, E2.3 | Сохранены оба оригинала этого ключа с автором и устройством. Передача автора в теле отклонена, чужому оператору отказано. |
| Повторы после применения и отказа | №49, A6.1, C0.10(2), T02 | Три разных конфликта в сумме, три записи аудита конфликтов. Идентичные повторы не добавили записей. Одно движение −8 кг, в другом резерве остались 2 кг. |

**Локально.** На старой реализации адресный тест упал из-за отсутствия последующего варианта. С правкой прошли сборка, deslop-please для TypeScript, C0 и 27/27 без пропусков на синтетике в изолированной PostgreSQL 15 с ограниченной ролью приложения.

**CI.** [C0 49077350711](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49077350711) и [C1 49077350700](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49077350700) прошли без падений. Все задания подтвердили checkout `210828f`. C0 проверил 104 операции, 6 примеров, 18 проверок схем, 83 строки трассировки и SQL. [Сервер и веб](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49077350700/job/150964298492) прошли, включая deslop и 27/27 с T02. Изолированная установка с восстановлением и проверка артефактов прошли. На [Android API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49077350700/job/150964298327) прошли 19 основных тестов. Три пропуска этой группы покрыты отдельно, очередь и смена сессии 2/2, обе фазы отката очереди по 1/1. Локально KVM недоступен. Повтор T02 проверен через серверный API без физического обрыва связи.

**Граница A8.5.** На синтетической БД с проведённым расходом мигратор №58 (по 021) отверг 022 как неизвестную миграцию. Сверка после отказа подтвердила неизменность факта, трёх вариантов, резервов и движения. Производственный откат с новыми фактами не доказан. Удалять факты, движения или историю миграций ради отката запрещено. До открытия приёма возврат к согласованной копии возможен только при доказанном отсутствии новых записей после её создания. После открытия требуется проверенное исправление или восстановление с сохранением всех принятых данных и связей. Физическая приёмка M1–M8 / L1–L4 и Test A8.4 открыты.

## 13 декабря 2026 · Кандидат №58 и исходная версия №59 до P2

**Приёмка [№58](https://github.com/LHONE-mf/Production-MF_V2/pull/58).** Независимое заключение передано владельцем для `103abd50ab0ed4f43e14f6ef710358bd16b1921a` поверх `3be5f53091cbb571a06eea4293a7fec5da6589ab`. Успешные [C0 49067468497](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49067468497) и [C1 49067468680](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49067468680) проверили `5a8f9bb6f50c118d9eb41b2b30ec6ba98ef878b9`. Дерево CI и head совпало, `212d2acc2b84481628113e564802ea5749c4f6b5`. Выполнен обычный fast-forward только в `candidate/phase-i`. GitHub подтвердил SHA кандидата и merged для №58.

### C2.1.10 · [№59](https://github.com/LHONE-mf/Production-MF_V2/pull/59) · исходная проверка до замечания P2

Ветка `feat/c2-1-10-mixing-consumption`, база №58, head `e5486c47a81faeddb0352cb9fe49d6186c1ad642`. Проверочная сборка GitHub `826662eaaa50d41e8df697706996acc03c7d0f3c` имеет то же дерево `e95e531f610a7c090b03459ec178ceb0edeb0c73`.

**Граница проведения.** A6.1, A6.6, №49, §§9.3/26.2, E2. POST `/operations/{operationId}/mixing-inputs/consume` доступен онлайн назначенному оператору. Сервер повторно проверяет права, актуальную утверждённую версию ПЗ, старт, резерв, упаковку, партию, единицу и качество под штатной блокировкой организации. Предварительный расчёт не разрешает движение. Только весь остаток одной строки резерва без потерь и с точным наблюдаемым остатком упаковки. Время автора хранится отдельно от серверного. Миграция 022 связывает движение с позицией и резервом. Для прикладной роли добавлено только изменение `reservations.remaining`. При восстановлении сохранять исходные факты, квитанции и движения.

**T02 на синтетике.** Две конкурирующие команды на 8 кг из 10 провели один факт, движение −8 кг и одну запись аудита применения. Остаток этой строки стал нулевым, физические 2 кг остались в резерве другого замеса. Ошибка вставки квитанции откатила эффект целиком. Повтор после commit со старым ключом и с новым ключом того же действия вернул исходную квитанцию. Два противоречивых варианта сохранились без дополнительного списания. Проверены отказы при снятом назначении, изменении качества после preview, несовпадении источника, версии, единицы, количества и остатка. Повтор проверен на уровне API без физического разрыва сети.

**Локально.** Прошли сборка сервера, deslop-please 0.2.0 для TypeScript, C0, 27/27 без пропусков на изолированной PostgreSQL 15 с ограниченной ролью, включая обновление схемы. До финального SHA были два сбоя. Проверка свежей БД ожидала 21 миграцию вместо 22. Затем тест подставил время из квитанции старта с точностью до мс, на 62 мкс раньше значения PostgreSQL. Исправлены счётчик и синтетическое время расхода. Отдельно проверен отказ за 1 мкс до старта. Публичный контракт старта и измерений не менялся.

**CI на точном дереве.** [C0 49072813354](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49072813354) прошёл, 104 операции, 6 примеров, 18 проверок схем, 83 строки трассировки, PostgreSQL DDL и ограничения. [C1 49072813390](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49072813390) прошёл без падений. Все четыре job подтвердили checkout `826662e`.

- [Сервер и веб](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49072813390/job/150950042260) прошли, включая deslop, 27/27, T02, T03 и миграцию 022. Проверки артефактов и [изолированной установки с восстановлением](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49072813390/job/150950042234) прошли.
- [Android API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49072813390/job/150950042360) прошёл в CI. Основная группа 19/19. Три пропуска основного прогона покрыты отдельно, OperatorQueue и Session 2/2 и обе фазы отката по 1/1. Chromium по HTTPS подтвердил показ `0.0100 test` и автора. В этом отдельном сценарии SQL подтвердил один старт, резерв 1 кг, физически 2 кг, без списания. Новое проведение проверено на сервере. Android-ввод расхода не добавлялся. Локально KVM недоступен.

**Открыто.** №59 остаётся draft. Частичное использование строки, ненулевые потери, офлайн, закрытие, выпуск и ОТК вне этого шага. Физическая приёмка M1–M8 / L1–L4, Test A8.4 и P2 точности времени №54 открыты.

## 13 декабря 2026 · Принят №57, предварительная сверка сырья в №58

**Кандидат.** Владелец передал повторное независимое заключение на [№57](https://github.com/LHONE-mf/Production-MF_V2/pull/57) без новых блокеров. Замечания P1 и P2 закрыты. Сверены база `3c32d78009933f0e652bcec9b667ac1fdd159197`, head `3be5f53091cbb571a06eea4293a7fec5da6589ab`, дельта после `06904c51` и дерево `1db21da9bd80d512b5d7b541964fe63eb78ae385`. Дерево совпало с merge `9ef913c4143e67184f099ac64dd5490095991b96` в зелёных [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49062040563) и [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49062040578). Без повторного CI выполнен обычный fast-forward только в `candidate/phase-i`. Удалённая ветка подтвердила head №57, GitHub отметил PR как merged.

### C2.1.10 · [№58](https://github.com/LHONE-mf/Production-MF_V2/pull/58) · принято после независимого ревью

Ветка `feat/c2-1-10-reserved-inputs` от №57. Проверка Android → веб в `f9a1f3d43a2679c7dfbfbcbcd7f32ca0e2e2cf1f`, серверная сверка в `103abd50ab0ed4f43e14f6ef710358bd16b1921a`. Дерево `212d2acc2b84481628113e564802ea5749c4f6b5` совпадает с GitHub merge `5a8f9bb6f50c118d9eb41b2b30ec6ba98ef878b9`. В кандидат не включён.

**Граница учёта.** По §9.3, §26.2 и A6.1 регистрация расхода требует атомарного движения и уменьшения резерва. Этот шаг предшествует регистрации. Он сверяет введённые количества по одной упаковке в транзакции только для чтения. Ответ `previewOnly` содержит автора текущей сверки из сеанса. Расчёт не сохраняется и не служит разрешением или квитанцией. Не добавлены второй баланс, новая рецептура, миграция, экран ввода расхода, закрытие, выпуск или ОТК.

| Правило | Проверенное поведение |
| --- | --- |
| №49, A4.3–A4.5, C0.6 | GET `/operations/{operationId}/mixing-inputs` возвращает исходные партии и упаковки действующего резерва текущей утверждённой версии ПЗ после старта. Назначение, бригада и участок проверяются сервером. |
| №49, A6.1, E2.1–E2.3 | POST `/operations/{operationId}/mixing-inputs/preview` проверяет резерв, единицу, количество, доступ и качество заново. Из 10 кг при вводе 7,1250 кг в замес расчётный остаток 2,875 кг. При наблюдаемом остатке 2,7 кг и потерях 0,125 кг остаётся 0,05 кг необъяснённой разницы. Проверены ноль, избыток на 10⁻¹⁸ кг, отказ при превышении резерва, чужой резерв, другая версия, блокировка качества и снятие назначения. |
| T02–T03 | Повтор расчёта не меняет физический остаток, движения или резерв. Полный T02 для фактического расхода с потерей квитанции и вторым идентификатором того же действия остаётся открытым. |

**Локально прошли** сборка, typecheck сервера, OpenAPI и трассировка, deslop-please для TypeScript, 27/27 с ограниченной ролью в изолированных БД PostgreSQL 15. Локальная проверка Chromium через HTTPS использовала подготовленное синтетическое наблюдение. Полный переход с Android проверен на API 35 в C1.

**Пройдено в CI.** [C0 49067468497](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49067468497) — 103 операции, 6 примеров, 18 проверок схем, 83 строки трассировки, DDL и ограничения. [C1 49067468680](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49067468680) — [сервер и web](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49067468680/job/150933055714) 27/27 без пропусков, включая новую сверку, сборка, deslop-please для TypeScript, проверка артефактов и [изолированная установка TEST](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49067468680/job/150933055712).

**[Android API 35 → HTTPS → Chromium](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49067468680/job/150933055808).** На той же изолированной БД и том же сервере с ограниченной ролью начальник открыл ПЗ-3 после штатного ввода оператора. Проверены GET по идентификатору этой операции, «Операция не закрыта», строка «Проба — 0.0100 test» и идентификатор назначенного автора в той же строке. Тест использует отдельный профиль браузера с временным тестовым УЦ и проверкой TLS. После просмотра SQL подтвердил один старт, резерв 1 кг, физически 2 кг, без расхода. Складское движение отдельной приёмки упаковки проверено самостоятельно.

**Сбои и пропуски.** Падений в C0/C1 нет. На эмуляторе прошли 19/19 в основной группе. Три пропуска проверены отдельно — очередь и смена сеанса 2/2 и обе фазы отката по 1/1. Локально KVM недоступен. Физическая приёмка M1–M8 / L1–L4, сквозной Test A8.4 и P2 точности времени №54 открыты. Последующая приёмка №58 зафиксирована выше.

## 13 декабря 2026 · №57 после независимого ревью · P1 и P2

**Решение.** По независимому заключению прежний head `06904c51f03328210c882247c1b58d1dd2e668eb` не интегрирован. [№57](https://github.com/LHONE-mf/Production-MF_V2/pull/57) принят после повторной проверки. На ревью передавали только [новую дельту](https://github.com/LHONE-mf/Production-MF_V2/compare/06904c51f03328210c882247c1b58d1dd2e668eb...3be5f53091cbb571a06eea4293a7fec5da6589ab). Ветка `feat/c2-1-10-android-measurement`, head `3be5f53091cbb571a06eea4293a7fec5da6589ab`, база при проверке — №56 `3c32d78009933f0e652bcec9b667ac1fdd159197`. Дерево `1db21da9bd80d512b5d7b541964fe63eb78ae385` совпадает с merge `9ef913c4143e67184f099ac64dd5490095991b96` в Actions.

| Дефект и правило | Изменение в существующем потоке | Проверка на синтетике |
| --- | --- | --- |
| P1 · №27–28, A4.5, A5.2–A5.4, E2.2 | При 400 `invalid_request` Vault одним сохранением переносит исходный запрос в историю отказов автора. После свежего GET видны первичное время, параметр, значение, единица, контекст и причина. У отказа нет повтора или редактирования. «Новое измерение» открывает пустую форму для отдельного наблюдения. | Клиент восстанавливает запись прежнего формата со временем до старта. Сервер отклоняет её. После пересоздания экрана и повторного открытия Vault сверяются байты тела, ключ, автор, статус и причина. Другой автор и другая операция не получают запись. |
| P2 · A4.5, A5.2–A5.4, C0.6 | После нажатия «Отправить» клиент сохраняет ключ и тело с первичным временем до предварительной проверки. После временного сбоя доступно «Проверить и отправить». Повтор проходит проверку среды и GET по текущему назначению, версии и старту. | Тестовый прокси возвращает 503 на первый GET перед отправкой. Проверяются ноль POST до повтора, новый GET, совпадение исходного ключа и тела, один успешный POST без повторного ввода. |

Серверные обработчики, роли, POST, склад и схема БД не менялись. Новая очередь, фоновая отправка и правила исправлений не вводились. Записи, уже удалённые прежним клиентом при отказе, эта правка не восстанавливает.

**Пройдено на новом дереве.** [C0 49062040563](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49062040563) — OpenAPI, 101 операция, 6 примеров, 18 проверок схем, 83 строки трассировки и PostgreSQL. [C1 49062040578](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49062040578) — [сервер и web](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49062040578/job/150915656030), 27/27 без пропусков на изолированном PostgreSQL с ограниченной ролью, проверка артефактов и [установка TEST](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49062040578/job/150915656212). Локально прошли проверка синтаксиса тестового прокси и git diff --check. deslop-please 0.2.0 для TypeScript/JavaScript прошёл локально и в C1.

**[Android API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49062040578/job/150915656282).** Прошли сборка, unit-тесты, основная группа 19/19. Три пропуска в общей группе проверены отдельно — очередь и смена сеанса 2/2, обе фазы отката по 1/1. Обе новые регрессии входят в OperatorQueueTest. Сохранились проверки потери ответа после записи, смены сотрудника и изоляции запоздалой квитанции. После четырёх POST (два ввода, один повтор и один отказ) SQL подтвердил ровно два оригинала, два применённых события и две записи аудита. Один старт, резерв 1 кг, физически 2 кг, без списания.

**Сбои и ограничения.** Падений C0/C1 на новой дельте нет. Локальный запуск deslop-please с параметром `--lang kotlin` завершился ошибкой неподдерживаемого языка в закреплённом релизе 0.2.0. Для Kotlin проверены структура дельты и штатные проверки Android. Локально KVM недоступен, эмулятор использован в CI. Физическая приёмка M1–M8 / L1–L4 и сквозной Test A8.4 открыты. Повторное ревью дельты №57 завершено без блокеров.

## 13 декабря 2026 · Принят №56, ввод измерения на Android в №57

**Кандидат.** По переданному владельцем независимому заключению принят [№56](https://github.com/LHONE-mf/Production-MF_V2/pull/56). Сверены родитель `dfcfe0a8fc05844d23d23eb590061c87299ed081`, точный head `3c32d78009933f0e652bcec9b667ac1fdd159197`, дельта трёх файлов web и дерево `8282a97d12881ad52f384d4e7b281041d6ebd6c4`. Оно совпадает с merge `0bc7ae5ab2f7d9d54f25724e25457cac5985023f` в зелёном [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49052198598). C0 прошёл локально, в Actions отфильтрован по путям. Chromium 12/12 задокументирован локально, первичного журнала в C1 нет. Повторных запусков не было. После обычного fast-forward удалённый `candidate/phase-i` подтвердил head №56, GitHub отметил PR как merged.

### C2.1.10 · [№57](https://github.com/LHONE-mf/Production-MF_V2/pull/57) · первоначальная версия до замечаний P1 и P2

Ветка `feat/c2-1-10-android-measurement` от №56, head `06904c51f03328210c882247c1b58d1dd2e668eb`. Дерево `8fc29070e450f570ff8e2480c2773f72b8d14314` совпадает с GitHub merge `33ea2e183f3228ec3690ad69e59311d8e12f35f4`. В кандидат не включён.

| Правило | Изменение и проверка |
| --- | --- |
| №28, №48–50, A4.4–A4.5, C0.6 | В очереди назначенного оператора «Измерение» открывает форму только после GET №55 для начатого замеса. Для личного исполнителя и участника бригады GET возвращает идентификатор использованного допуска. Он нужен для POST №54, в том числе когда старт подтвердил другой сотрудник. Проверяется точный состав ответа по ролям. |
| A4.5, E1.6, E2.2–E2.3 | Одно число без перевода в Double, единица, параметр, необязательный контекст пробы. Запятая нормализуется в точку. Время берётся с устройства при первой отправке. Автор определяется сервером. Квитанция сверяется с операцией, версией, допуском, сотрудником, идентификатором измерения и временем. |
| A5, A7, T10, T12 | Тот же зашифрованный Vault, отдельный ключ записи в области сервера, организации, устройства, автора и операции. При потере ответа открыть измерение повторно и нажать «Повторить измерение». Только явный повтор по Wi-Fi с исходными ключом и телом. Смена сеанса и запоздалая квитанция проверяются отдельно. |

**Первый прогон.** На `b17cf3dc8178826557cec50d7d2d473f1d431ce0` прошли [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49057138923), сервер 27/27, установка TEST и основная группа API 35, включая запоздалый результат в другой сессии. [C1 остановился в OperatorQueueTest](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49057138965/job/150899851945). Первая запись получила 201, при втором вводе кнопка отправки была недоступна, второго POST в журнале нет. Обработчики полей могли перезаписать соседнее изменение до перерисовки Compose. В `06904c5` каждое изменение применяется к последнему состоянию формы. Добавлены проверки обоих тел, включая контекст и время. Таймауты сохранены.

**Локально на первом дереве** прошли C0 с DDL и ограничениями, typecheck и сборка сервера, 27/27 на изолированном PostgreSQL 15 с ограниченной ролью, deslop-please для TypeScript, сборки debug и androidTest, Android unit 8/8. Локально нет KVM. Финальное дерево проверяется штатным CI.

**Проверки до ревью прошли.** [C0 49058128615](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49058128615) — 101 операция, 6 примеров, 18 проверок схем, 83 строки трассировки и PostgreSQL. [C1 49058128599](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49058128599) — [сервер и web](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49058128599/job/150903059060) 27/27 без пропусков, включая A4.5, сборки, deslop-please для TypeScript, политика артефактов и [изолированная установка TEST](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49058128599/job/150903058831).

**[Android API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49058128599/job/150903059061).** Основная группа 19/19, включая изоляцию запоздалого результата. Три пропуска проверены отдельно — очередь и смена сеанса 2/2, обе фазы отката по 1/1. Начатый замес, первый ввод `0,0100` → `0.0100`, второй `-2.500` с потерей ответа после записи. Проверены отсутствие ложного успеха, пересоздание экрана, недоступность повтора второму сотруднику, возврат автора, совпадение ключа, тела, времени и идентификаторов. SQL подтвердил два оригинала, два применённых события и две записи аудита после трёх POST. Один старт, резерв 1 кг, физически 2 кг, списания нет. Изменения отдельной штатной приёмки упаковки учтены в проверке склада.

**Осталось.** На финальном дереве упавших проверок нет. Личное назначение проверено сквозным вводом Android. Бригадный доступ к идентификатору старта проверен серверным сценарием, отдельный ввод с устройства второго участника бригады не выполнялся. До независимого ревью №57 кандидат остаётся на №56. Миграций и изменений POST нет. Офлайн-отправка, расход, закрытие, выпуск и ОТК вне среза. P2 времени из №54, сквозной Test A8.4 и физическая приёмка M1–M8 / L1–L4 открыты.

## 13 декабря 2026 · Принят №55, веб-просмотр измерений в №56

**Кандидат.** Владелец передал независимое заключение без блокеров на [№55](https://github.com/LHONE-mf/Production-MF_V2/pull/55). Сверены родитель `8435bae586f9c99ef9a635f1f593188b5232b032`, одобренный head `dfcfe0a8fc05844d23d23eb590061c87299ed081` и дерево `60abf5e3a0a109d59ba05feb4285958d90b2f4ef`. [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49046453999) и [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49046454108) прошли на том же дереве в merge `71bad90aea77d439f5100db542679a5c4732b6e2`. Повторных запусков не было. После fast-forward удалённый `candidate/phase-i` подтвердил точный head №55. GitHub отметил №55 как merged.

### C2.1.10 · [№56](https://github.com/LHONE-mf/Production-MF_V2/pull/56) · принят после независимого ревью

Ветка `feat/c2-1-10-web-measurements` от №55, head `3c32d78009933f0e652bcec9b667ac1fdd159197`. Дерево `8282a97d12881ad52f384d4e7b281041d6ebd6c4` совпадает с GitHub merge `0bc7ae5ab2f7d9d54f25724e25457cac5985023f`. Включён в кандидат после независимого ревью.

| Правило | Как проверить |
| --- | --- |
| A4.4–A4.5, №28, №48–50 | Начальник открывает ПЗ, подтверждённый маршрут, выданный замес и «Показать измерения». Только GET №55 даёт статус «Операция не закрыта», исходную строку значения, единицу, автора, время, контекст и партию при наличии. Пустой список отличается от недоступного замеса. |
| C0.6, E2.3 | Сверить смену операции, версии и сеанса во время запроса. При обновлении старые значения убираются. Видимая панель перепроверяет доступ через 30 секунд после успеха. При скрытии вкладки просмотр закрывается. При ошибке и потере связи доступен повторный запрос. |
| Граница доступа | Веб-вход мастера сервер не разрешает. Вход и права не расширены. Кабинет не добавлялся. Технолог и ОТК доступа к незакрытому замесу не получают. |

**Локально прошли** сборки сервера и web, typecheck web, deslop-please для TypeScript, C0 (101 операция, 6 примеров, 18 проверок схем, 83 строки трассировки, DDL и ограничения на отдельной БД PostgreSQL 15). Фильтр путей C0 в Actions не включает изменения только в web.

**Chromium 156 — 12/12.** Финальная сборка проверена через HTTPS с доверенным тестовым УЦ, приложением под ограниченной ролью и изолированной копией синтетических данных. ПЗ-22 показало `0.0100 test` с контекстом, автором и партией, ПЗ-23 — пустой список на подготовленном старте, ПЗ-24 — реальный 404. Проверены отключение сети и повтор, выход из соседней вкладки, сигнал скрытия страницы, отсутствие панели у технолога. В Playwright смоделированы 403, 500, утрата видимости при автоматическом обновлении, несовпадение версии и задержки реальных ответов при смене ПЗ и потере сеанса. Вспомогательный клиент перехвата сначала не доверял тестовому УЦ. УЦ подключён без отключения проверки TLS. Окончательный прогон сверён с файлом сборки.

**[C1 49052198598](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49052198598) прошёл.** [Сервер и web](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49052198598/job/150883657191) — 27/27 без пропусков, включая A4.5, сборку и deslop-please. Прошли политика артефактов и [изолированная установка TEST](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49052198598/job/150883657289). [Android API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49052198598/job/150883656950) — 18/18 в основной группе. Три пропуска проверены отдельно — очередь и смена сеанса 2/2, обе фазы отката по 1/1. SQL подтвердил один старт, резерв 1 кг, физический остаток 2 кг и отсутствие списания.

**Осталось.** Упавших итоговых проверок нет. №56 принят на точном проверенном head. Ввод, офлайн, складские изменения, закрытие, выпуск и ОТК не входили в срез. P2 по точности времени из №54, сквозной Test A8.4 и физическая приёмка M1–M8 / L1–L4 открыты.

## 13 декабря 2026 · Принят №54, чтение промежуточных измерений в №55

**Кандидат.** Владелец передал независимое заключение без блокеров на [№54](https://github.com/LHONE-mf/Production-MF_V2/pull/54). Перед приёмкой сверены прямой родитель `3e9dc33dd92ecee5b9a49bc16fe2489b89b987b8`, head `8435bae586f9c99ef9a635f1f593188b5232b032` и дерево `31b297dec1ac3461831e289d450c5b0d6639a1af`. Оно совпало с GitHub merge `c294be517bdb7a682e404d836246ed55157abb08` в [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49039279582) и [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49039279597). Проверки не перезапускались. После обычного fast-forward удалённый `candidate/phase-i` подтвердил точный SHA №54, GitHub отметил PR как merged.

**P2 из ревью №54 остаётся открытым.** В проверке времени записи JavaScript сравнивает значения с точностью до миллисекунд, PostgreSQL хранит доли секунды до микросекунд. В действующей квитанции время старта передаётся до миллисекунд. На границе старта возможна потеря различия внутри одной миллисекунды. Для отдельной правки проверить значения по обе стороны этой границы и согласовать точность проверки с квитанцией. Контракт POST и проверка времени в №55 не менялись.

### C2.1.10 · [№55](https://github.com/LHONE-mf/Production-MF_V2/pull/55) · принят после независимого ревью

Ветка `feat/c2-1-10-read-measurements` от №54, head `dfcfe0a8fc05844d23d23eb590061c87299ed081`. Дерево `60abf5e3a0a109d59ba05feb4285958d90b2f4ef` совпало с GitHub merge `71bad90aea77d439f5100db542679a5c4732b6e2`. Включён в кандидат после независимого ревью.

| Правило | Проверенное поведение `GET /operations/{operationId}/measurements` |
| --- | --- |
| №28, №48–50, A4.1, A4.5, C0.6 | После подтверждённого старта по текущей утверждённой версии ПЗ возвращаются статус «Операция не закрыта» и только применённые сервером измерения. Проверены пустой список, скрытие неподтверждённой записи, точный состав ответа, исходная десятичная строка, контекст, время и автор. |
| A4.4–A4.5, T12 | Доступны начальнику своей организации, мастеру своего участка, назначенному оператору или действующему участнику бригады на закреплённом участке. Проверены отказы без сессии, для иных ролей, чужой организации и участка, после снятия назначения или участка. Авторство не сохраняет доступ. Ответы для недоступного и отсутствующего замеса совпадают. Проверен заголовок `Cache-Control` со значением `no-store`. |

История смены исполнителей после старта создана только в изолированной тестовой базе. Запрет такой замены через действующий API сохранён и проверен.

**Прошло.** [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49046453999) — OpenAPI 101 операция, 83 строки трассировки, DDL и ограничения. [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49046454108) — [сервер 27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49046454108/job/150864914747) без пропусков, включая A4.5, deslop-please для TypeScript, сборка, политика артефактов и [установка TEST](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49046454108/job/150864914764). [Android API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49046454108/job/150864914462) — 18/18 в общей группе, отдельно очередь 2/2 и обе фазы отката по 1/1. SQL подтвердил один старт без списания. Локально на синтетических базах PostgreSQL 15 с ограниченной ролью прошли 27/27 до добавления проверки неприменённого события. Итоговый сценарий с этой проверкой прошёл в CI.

**Сбои и пропуски.** Упавших проверок нет. Три пропуска в общей группе Android относятся к указанным отдельным запускам. Эмулятор проверял существующие сценарии, новый GET проверялся на сервере. Клиентский экран, офлайн, складские изменения, закрытие, выпуск и ОТК в этот срез не входят. Физическая приёмка M1–M8 / L1–L4 и сквозной Test A8.4 остаются открытыми.

## 12 декабря 2026 · Приняты оба P1, начата серверная запись измерений

**Кандидат.** Независимое заключение передано владельцем на оба исходных SHA. Ветка `candidate/phase-i` продвинута двумя обычными fast-forward. После каждого проверен удалённый head и статус merged на GitHub.

1. [№48](https://github.com/LHONE-mf/Production-MF_V2/pull/48) принят от `5da99c536206299abbbd957aae292e928f99b80f` до `3fcf608d946f73e41b72ccc2351b551f82eeb0d9`. Дерево `b14c6c8a801709a6d7299a170d32d16225d4b3ef` совпало с одобренным, локальный C0 и [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49032354649) подтверждены.
2. [№49](https://github.com/LHONE-mf/Production-MF_V2/pull/49) обновлён от одобренного `bc0da100ac71201135110864d8f15e7032558d38` ([исходный C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49032347760), дерево `42bb71df42a79f5f88e8ee1065b8f4074a83014c`) с включением №48. Обе дельты совпали побайтно с одобренными патчами. Принят `3e9dc33dd92ecee5b9a49bc16fe2489b89b987b8`. Его дерево `bd83fdd16d0ebb98e3679196fddda41e7a5697a8` совпало с проверенным локально и с GitHub merge `c62af8f854a0a597b3ee58fdfe019c98af42e5d6`.

**Совместная проверка №49.** На этом дереве уже прошли локальный C0 с DDL и ограничениями на PostgreSQL 15 и JVM 8/8, включая WifiPolicy и NetworkRoutes. GitHub C0 фильтрами не выбран. Новый [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49037655616) прошёл. [Сервер 27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49037655616/job/150836248318) подтвердил T03 и сохранность подписанных оригиналов. [API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49037655616/job/150836248594) 18/18 в основной группе, включая Room и MaterialRetry. Три пропуска в общей группе выполнены отдельно — OperatorQueue и OperatorQueueSession 2/2 с изоляцией сотрудников, откат и возврат очереди v3 по 1/1. SQL подтвердил один запрос материалов, один старт, резерв 1 кг, физические 2 кг без списания, единственное зачисление принятой упаковки.

### C2.1.10 · [№54](https://github.com/LHONE-mf/Production-MF_V2/pull/54) принят 13 декабря

Ветка `feat/c2-1-10-mixing-measurements`, head `8435bae586f9c99ef9a635f1f593188b5232b032` от принятого №49. GitHub merge `c294be517bdb7a682e404d836246ed55157abb08` имеет то же дерево `31b297dec1ac3461831e289d450c5b0d6639a1af`.

| Контракт | Реализация и проверка |
| --- | --- |
| №48–50, A4.5, C0.6, E2.3 | `POST /operations/{operationId}/measurements` записывает одно первичное числовое наблюдение для подтверждённого старта. Автор и устройство взяты из сессии, время факта и время регистрации разделены. Проверены отказы до старта, при чужом назначении, подмене автора, неверной версии и партии вне резерва. |
| A5, A6.1, C0.6–7 | В T03 два одновременных запроса с одним ключом дали одну запись, одно событие и один след аудита. Изменённое тело либо повторный ID измерения с новым ключом отклонены. Сохранены исходная точность и контекст. Резерв, физические остатки и движения не менялись. |
| A7–A8 | Миграция 021 проверена на синтетических базах с ограниченной ролью. Повторное применение безопасно, у приложения нет UPDATE и DELETE на измерениях. |

**Результаты №54.** Прошли [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49039279582), [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49039279597), [сервер 27/27 с измерениями и миграцией](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49039279597/job/150841545296), deslop-please 0.2.0 для TypeScript, политика артефактов и [установка TEST](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49039279597/job/150841545291). [API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49039279597/job/150841545002) подтвердил прежние сценарии 18/18, отдельно очередь 2/2 и обе фазы отката. Складские инварианты сохранены. Измерения проверены серверными тестами. Локально прошли проверка типов, сборка, C0 (100 операций, 83 строки трассировки) и 27/27 на изолированном PostgreSQL 15.20. При первой попытке локальный кластер был занят проверкой C0. После её завершения серверные тесты выполнены на свежих базах. Упавших задач CI на новых головах нет.

**Принято.** №54 ограничен онлайн-записью. Чтение промежуточных результатов вынесено в №55.

## 12 декабря 2026 · Принят №47, обновлены оба P1

**Кандидат.** Владелец передал итог независимого ревью без блокеров на [№47](https://github.com/LHONE-mf/Production-MF_V2/pull/47) `5da99c536206299abbbd957aae292e928f99b80f`. Проверены предок `3d06a0422c7461cbb1f02c247f6bc89b4c846d0e`, [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48969508579), [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48969508587) и совпадение дерева `cd458fb3b2d9798125789e1ae523ce363cb97062` с merge `415d35e2d7b243badd864a59344e3d9debc0d598`. После перевода в Ready выполнен обычный fast-forward только `candidate/phase-i`. Повторный запрос remote подтвердил точный head №47. GitHub отметил PR как merged.

**Новая дельта.** Обе ветки включают принятую базу. У каждой дерево CI совпало с head.

- [№48](https://github.com/LHONE-mf/Production-MF_V2/pull/48) · `3fcf608d946f73e41b72ccc2351b551f82eeb0d9`, дерево `b14c6c8a801709a6d7299a170d32d16225d4b3ef`. [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49032354649), [сервер 27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49032354649/job/150819089239), [API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49032354649/job/150819089041) 15/15, очередь 2/2, обе фазы отката прошли. JVM 6/6. При `envelope_too_large` черновик сообщает о превышении 48 КиБ и сохранности оригинала. После повторного открытия Room проверены исходное содержимое с подписью, блокировка, сохранение `queued` и отсутствие серверной версии.
- [№49](https://github.com/LHONE-mf/Production-MF_V2/pull/49) · `bc0da100ac71201135110864d8f15e7032558d38`, дерево `42bb71df42a79f5f88e8ee1065b8f4074a83014c`. [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49032347760), [сервер 27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49032347760/job/150819068175), [API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49032347760/job/150820266943) 14/14, включая смену версии в редакторе и MaterialRetry, очередь 2/2, обе фазы отката прошли. JVM 8/8, включая WifiPolicy и NetworkRoutes. В редакторе ПЗ Android основание берётся из `requirements.recipeBasis` текущей версии. Chromium на синтетических ответах проверил обе версии техкарты и ПЗ. Исходная норма 100 г на 1 кг, для 0,5 кг показаны серверные 50 г. У старой версии явно указано отсутствие основания. Серверный пересчёт и подписанный v3 не менялись.

**Объединение №47 и 7dea0ebb.** В `f708935f557520aa0d037e9c7013a2d04fbdf489` оставлен один NetworkRoutes. Повторные уведомления о том же состоянии отфильтрованы, потеря сети и смена маршрута учитываются. Отмена при запрещённой сети и VPN, проверка TLS сохранены. MaterialRetry использует тот же наблюдатель. В №49 проверяются ключ, путь, тело и квитанция повтора, «8 kg» при повторном открытии и отсутствие третьего POST.

**Что проверено.** На обоих новых head C1 прошли deslop-please 0.2.0 для TypeScript, установка TEST, политика артефактов и T03. Три пропуска в общей группе API 35 относятся к сценариям с отдельными фикстурами. OperatorQueue и OperatorQueueSession проверили потерю ответов, повтор, пересоздание экрана и изоляцию сотрудников. SQL подтвердил по одному запросу материалов и записи аудита, один старт, резерв 1 кг при физических 2 кг без расхода. Одна упаковка принята с единственным зачислением 2 кг, вторая ожидает. Откат и возврат очереди v3 прошли отдельно.

**Сбой до компиляции.** [Первая задача Android №49](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49032347760/job/150819068100) не разрешила реализацию KSP `2.1.10-1.0.31`. Причина недоступности на раннере из журнала не установлена. После проверки POM и JAR на настроенном Maven Central (HTTP 200, SHA-256 совпали с кэшем Gradle) и успешной сборки №48 с той же конфигурацией повторили только Android на прежнем SHA. Настройки зависимостей не менялись.

**Локальная совместимость.** Фильтр GitHub C0 не выбрал изменённые пути. Локально на обоих head и на совместном дереве `bd83fdd16d0ebb98e3679196fddda41e7a5697a8` прошли штатный валидатор C0 (99 операций, 6 примеров, 18 проверок схем, 83 строки трассировки), DDL и `c0.sql` на отдельных базах PostgreSQL 15.20 с ограниченной ролью. На совместном дереве также прошли проверка типов, сборки web/server, debug и androidTest, JVM 8/8, сервер 27/27 с ограниченной прикладной ролью, включая T03, миграции и подписи v3. Это локальная проверка совместимости. Совместный C1 с API 35 проведён позже, результаты приведены выше. Локально KVM недоступен. M1–M8 / L1–L4 открыты.

**Закрыто после этой проверки.** Обе дельты получили независимое одобрение и приняты в кандидат.

## 12 декабря 2026 · Повтор запроса материалов после возврата Wi-Fi

В [№49](https://github.com/LHONE-mf/Production-MF_V2/pull/49), [№50](https://github.com/LHONE-mf/Production-MF_V2/pull/50) и [№51](https://github.com/LHONE-mf/Production-MF_V2/pull/51) включён один [коммит 7dea0ebb54c20a51ec1f23a2d2a3176de8d14fab](https://github.com/LHONE-mf/Production-MF_V2/commit/7dea0ebb54c20a51ec1f23a2d2a3176de8d14fab) от `candidate/phase-i` на `3d06a0422c7461cbb1f02c247f6bc89b4c846d0e`. Деревья GitHub merge для каждой проверки совпали с соответствующим head.

**Где терялась квитанция.** У №48–52 совпадали обработчики очереди, диалог, WifiApi, сценарий и прокси. В исходных прогонах ниже №48 и №52 прошли тот же шаг. В №49 и №51 прокси зарегистрировал два ответа 201, но экран не показал «8 kg». В №50 зарегистрирован один 201. По журналу завершённых ответов нельзя установить, дошёл ли второй POST. Зелёный №47 использует другое наблюдение за сетью и другую подготовку повтора.

WifiApi менял ревизию даже при повторном уведомлении с прежними условиями доступа. Диалог проверяет ревизию при нажатии и получении ответа. Её изменение отменяет отправку или сбрасывает квитанцию. При сохранённом ключе автоматическое чтение заблокировано до явного повтора. Точный системный callback старых прогонов не записан. В регрессии Compose одинаковое уведомление между отправкой и ответом сохраняет «8 kg», потеря доступа убирает квитанцию. Отдельно проверены смена сети и VPN.

Теперь наблюдатели различают сеть и значимые для доступа свойства. Проверки TLS, права и таймауты сохранены. На синтетическом HTTPS первый ответ удерживается после записи. После возврата Wi-Fi проверяются второй 201, совпадение ключа, пути, тела и квитанции, «8 kg» при повторе и повторном открытии, ровно два POST. SQL подтверждает один новый запрос, одну запись аудита и отсутствие постороннего движения запасов.

| PR | HEAD | CI | API 35, общая группа | Очередь и откат |
| --- | --- | --- | --- | --- |
| №49 | `86ec55e80acffc2e8d5f3bdde5fe2c3621bdf6fe` | [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49023229275) · [сервер 27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49023229275/job/150789581607) | [13/13](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49023229275/job/150789581413) | 2/2, обе фазы прошли |
| №50 | `9de5c921810e04f5d01f863d08e0a556d615f7eb` | [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49024342847) · [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49024342841) · [сервер 27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49024342841/job/150793209371) | [12/12](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49024342841/job/150794400296) | 2/2, обе фазы прошли |
| №51 | `7ad0c0fd66b0f2196f604293474214f34fb57809` | [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49024345671) · [сервер 27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49024345671/job/150793219453) | [12/12](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49024345671/job/150793219473) | 2/2, обе фазы прошли |

**Прошло.** Во всех трёх C1 прошли также установка TEST, политика артефактов и deslop-please для TypeScript. На №49 Chromium с синтетическими ответами показал 100 г на 1 кг и полученные от сервера 50 г на партию 0,5 кг, отдельный итог нескольких партий и отсутствие расчёта без основания. Серверный сценарий проверил 50 г до и после изменения карты. Android проверил подпись нормы версии и отсутствие основания. В №50 по №17–18 критический отзыв блокирует продолжение, маршрут и выдачу, оставляет приостановку. При некритическом отзыве для продолжения нужно явное решение.

**Сбой до компиляции.** [Первая задача Android №50](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49024342841/job/150793209583) не разрешила KSP 2.1.10-1.0.31. Эмулятор не запускался. После HTTP 200 для обоих POM на repo1.maven.org, успешной локальной сборки и прохождения сборки №51 с теми же настройками повторили только Android на прежнем SHA. Причина недоступности на первом раннере из лога не установлена.

**Охват.** Три сценария со специальными фикстурами пропущены в общей группе каждого C1 и прошли отдельно. C0 для №49 и №51 не выбран фильтрами. Локально на №49, №50 и сборном дереве №48–52 `55746e06e3f7c4f1ce386b478ee7eda0b1e83ee2` прошли сборки debug и androidTest, JVM 7/7. На сборном дереве эмулятор не запускали, локально нет KVM. Физические M1–M8 / L1–L4 открыты.

**История.** Конфликты №49 с №47 в `WifiApi.kt` и `OperatorQueueTest.kt` устранены после приёмки №47. Новые результаты приведены выше.

## 12 декабря 2026 · Ворота C2.1.9 и исправления Business

База проверок — `candidate/phase-i` на `3d06a0422c7461cbb1f02c247f6bc89b4c846d0e`. Ветка не продвигалась. Для строк ниже деревья проверенных GitHub merge-коммитов совпадают с деревьями указанных head. Проверки отдельных веток не подтверждают их совместную работу на эмуляторе.

### [№47](https://github.com/LHONE-mf/Production-MF_V2/pull/47) · история приёмки

**Прошло.** `5da99c536206299abbbd957aae292e928f99b80f`, merge `415d35e2d7b243badd864a59344e3d9debc0d598`, дерево `cd458fb3b2d9798125789e1ae523ce363cb97062`. [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48969508579), [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48969508587), [сервер 27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48969508587/job/150616852165). [API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48969508587/job/150616851890) подтвердил отдельные 2/2 сценария очереди и обе фазы отката. Потеря двух квитанций, смена сотрудника и пересоздание Activity завершились одним подтверждением старта. SQL показал 1 кг в резерве при 2 кг физически и отсутствие расхода.

**Закрыто.** Первое заключение охватывало `0a5f7c372637d40a38b3eba662c0c50f1bc5d681`. Затем владелец подтвердил независимую проверку до `5da99c536206299abbbd957aae292e928f99b80f` включительно.

### Исправления от общей базы

- [№48](https://github.com/LHONE-mf/Production-MF_V2/pull/48) · A5.2–4, C0.7. Размер окончательного UTF-8 проверяется после подписи до вставки оригинала и outbox. В Fastify изолированная подписанная запись с пробельным заполнением до 49 152 байт проходит, ещё один байт даёт 413. Оригинал и подпись сохраняются при постоянном отказе. Независимая запись доступна и за 25 зависимыми правками. HTTP 400 для v3 при откате сервера по-прежнему допускает повтор. Тест повторного открытия Room не моделирует завершение процесса.
- [№49](https://github.com/LHONE-mf/Production-MF_V2/pull/49) · №49, E1.5, решение от 07.12. Chromium с синтетическими ответами показал исходные 100 г на 1 кг, серверные 50 г для партии 0,5 кг, отдельный итог нескольких партий и отсутствие расчёта без основания. Сам расчёт проверяет серверный сценарий. Android-тест проверяет подпись нормы конкретной версии и отсутствие основания. У техкарты нет выбранной партии. На Android отдельное взаимодействие с редактором техкарты не проверялось.
- [№50](https://github.com/LHONE-mf/Production-MF_V2/pull/50) · №17–18. Критический отзыв требует безопасной остановки и изоляции. Проверены 409 при попытке продолжения, запрет маршрута и выдачи, затем успешная приостановка. При некритическом отзыве явное решение по действующему ПЗ допускает маршрут и выдачу. Chromium с синтетическими ответами проверил доступность кнопки. Новых полномочий на критический запуск нет.
- [№51](https://github.com/LHONE-mf/Production-MF_V2/pull/51) · A5.3, A5.17–18. Разделены применение, ожидание и проблемы. Признак отправки живёт только во время запроса. Для чужих очередей публикуются два суммарных числа без авторов и содержания. Проверка Room различает полученное, ожидающее зависимости, применённое, конфликт и отказ.
- [№52](https://github.com/LHONE-mf/Production-MF_V2/pull/52) · A7.5, A8. Инструкции C1.2–C1.4 и политика хранения сверены с условиями `workflow_dispatch` в C1. Локально 9/9 проверок политики. Ручную загрузку и выпуск APK не запускали.

**Промежуточные сбои.** В №48 локальный deslop отметил превышение 2 000 строк при первом варианте теста. Проверка границы вынесена в сценарий поступления. На `9bd88ba1cbf16b8b87dee8afb273f871a401b4d9` [сервер 27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019079863/job/150776111792) и основная группа Android прошли. [Отдельная очередь](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019079863/job/150776111561) остановилась на ожидании 8 кг после возврата Wi-Fi. Следующий коммит добавил постраничный отбор готовых событий и регрессию. Прежний запуск не повторяли.

**Совместимость без слияния.** Локально применены изменения №48–52 к указанной базе в отдельной копии. Дерево `c43614a4063ba25c0b233fb3df01fe25c6673898` без конфликтов. Прошли проверка типов, deslop-please 0.2.0 для TypeScript, пять сценариев Chromium с синтетическими ответами, сборки debug и androidTest, JVM 5/5. Закреплённая версия deslop не поддерживает Kotlin. Локального KVM нет.

### Прогоны до исправления повторной отправки

Сборки Android, JVM, серверные тесты на изолированном PostgreSQL 15 с ограниченной прикладной ролью, проверка политики артефактов и установка TEST прошли во всех пяти PR. В столбце Android сначала указана основная группа API 35. Три сценария со специальными фикстурами штатно пропускаются в общей группе и запускаются отдельно. C0 сработал для изменения OpenAPI в №50. Для остальных четырёх веток фильтры C0 не выбрали файлов.

| PR | HEAD | CI, сервер и установка | Android API 35 |
| --- | --- | --- | --- |
| [№48](https://github.com/LHONE-mf/Production-MF_V2/pull/48) | `c952b8b0853101cabcd336453b5df11abc7c7034` | [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019981097) · [27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019981097/job/150779027393) · [TEST прошёл](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019981097/job/150779027404) | [14/14](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019981097/job/150779027069) · очередь 2/2, обе фазы отката прошли |
| [№49](https://github.com/LHONE-mf/Production-MF_V2/pull/49) | `c109dad271adcec8f7c0f6c9df5902a0bbef3d61` | [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019296996) · [27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019296996/job/150776829554) · [TEST прошёл](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019296996/job/150776829608) | [12/12](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019296996/job/150776829290) · очередь 1/2, откат не запускался |
| [№50](https://github.com/LHONE-mf/Production-MF_V2/pull/50) | `221524d9cf3c23f1d8e9b04702c93356bf54c371` | [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019436930) · [C0 прошёл](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019436668) · [27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019436930/job/150777287592) · [TEST прошёл](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019436930/job/150777287409) | [11/11](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019436930/job/150777287499) · очередь 1/2, откат не запускался |
| [№51](https://github.com/LHONE-mf/Production-MF_V2/pull/51) | `5adb993570cc4cbfd060aa9e6c4caa5ce6c9f185` | [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019678366) · [27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019678366/job/150778036075) · [TEST прошёл](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019678366/job/150778036043) | [11/11](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019678366/job/150778035936) · очередь 1/2, откат не запускался |
| [№52](https://github.com/LHONE-mf/Production-MF_V2/pull/52) | `d9dcf1ada20c8a96a4f66e042c6930282ca53668` | [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019698388) · [27/27](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019698388/job/150778100035) · [TEST прошёл](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019698388/job/150778099813) | [11/11](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/49019698388/job/150778100065) · очередь 2/2, обе фазы отката прошли |

**Первичные сбои C1 №49, №50, №51.** В отдельном `OperatorQueueTest.kt:212` после возврата Wi-Fi и ручного повтора запроса материалов не появилась строка «8 kg». В журнале прокси №49 и №51 два ответа 201, в №50 один. При том же коде очереди на №52 сценарий прошёл. В №47 уже менялись наблюдение за маршрутом и сохранение формы. Эти изменения отдельно не переносили и прогоны без новой причины не повторяли. После независимого заключения и принятия №47 нужна проверка этих срезов на обновлённом дереве кандидата. Результаты после исправления приведены в начале документа.

**Не проводились** физические M1–M8 / L1–L4, работа на реальном сервере и сквозной Test A8.4. Для следующего среза нужны закрытые ворота №47 и обоих P1. Первый шаг C2.1.10 после их закрытия — измерения одной запущенной партии с автором, исходными партиями и защитой от дублей. Участок остаётся комнатой. Расход, закрытие, выпуск, приёмка и ОТК остаются разными фактами.

## Передача кандидата C2.1.6

- [x] Ветка [candidate/phase-i](https://github.com/LHONE-mf/Production-MF_V2/tree/candidate/phase-i) продвинута fast-forward до принятого [PR №30](https://github.com/LHONE-mf/Production-MF_V2/pull/30) `714269684e8edf7dbc1a2ce3d215ee6493d59ac1`. Chromium, независимое ревью и [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47737764882) прошли. Веб-форма начальника позволяет заменить одного участника бригады до запуска.
- [x] Проверенный объём на синтетическом маршруте из сырья: подтверждение маршрута и выдача начальной операции через REST, очередь участка на веб и Android, личные отметки, серверная сортировка по приоритету и ручная перестановка внутри одного приоритета. Первичное индивидуальное и бригадное назначение проверено через веб начальника. Замена исполнителя и одного участника бригады до запуска проверена через REST, с сохранением истории.
- [x] Веб-выдача начальной операции по уже подтверждённому маршруту проверена в Chromium. Подтверждение маршрута, ручная перестановка и замены проверены как серверные команды. Выдача зависимых операций и старт остаются открытыми.
- [x] Андрей подтвердил 6 декабря по №71: мастер переставляет операции только внутри одного приоритета. Между приоритетами перестановка запрещена. [Журнал решений](05_DECISION_LOG.md)
- [ ] Положительный подбор полуфабриката остаётся обязательным для Phase I. После подтверждённого выпуска C2.1.10 и допуска ОТК, когда он нужен, подобрать его в другом ПЗ и перепроверить доступность при утверждении. Windows Test и физическая приёмка M1–M8/L1–L4 остаются открытыми.

## C2.1.7 — исходная потребность в сырье

Код `1675307d9a95a2f345b9272c25ed67b93b064fec`, [PR №31](https://github.com/LHONE-mf/Production-MF_V2/pull/31), база принятого PR №30. По §9.3, §10, №49 и решению Андрея от 7 декабря норма относится к базовой массе рецептуры. Сервер суммирует плановые массы групп с учётом их количества и пропорционально пересчитывает норму. Единица строки остаётся единицей материала в номенклатуре. [Журнал](05_DECISION_LOG.md) · [REST](22_C0_OPENAPI.yaml)

Техкарта задаёт базовую массу через существующий серверный REST, которая переходит в снимок при направлении ПЗ по карте. Копирование и новая версия сохраняют основание, а явный выбор новой карты использует её утверждённую версию. Для ПЗ без карты основание можно ввести через существующую серверную команду создания версии. Обычное утверждение фиксирует снимок. GET читает только текущую утверждённую версию ПЗ собственной организации через действующий допуск начальника или технолога. Снимок без базовой массы даёт 409. Неточной десятичной записи соответствует 409 до решения об округлении. Формы клиентов и содержимое подписанного v3 сохранены: поле живёт в серверном контракте техкарты и версии ПЗ и не входит в схему личного черновика. После принятия записей с этим полем используйте проверенную совместимую цель восстановления ниже.

- **Пройдено.** Изолированный HTTPS и PostgreSQL с ограниченной ролью: публикация карты, направление и утверждение ПЗ из черновика, 404 для личного черновика, точные 50 г и идентичное чтение по повтору без складской дельты. Серверные сценарии 25/25: смешанные группы 137,5 г, отсутствие базовой массы, чужая организация, новая карта и версия ПЗ, бесконечная десятичная дробь, сохранность оригиналов v3. Сборка сервера, deslop, OpenAPI и `git diff --check` прошли. Штатные C0/C1 привязаны в PR.
- **Не пройдено на промежуточном diff.** Проверка типов и лимит длины файла тестов. Адресный сценарий вынесен рядом с расчётом, итоговые локальные проверки прошли.
- **Пропущено.** Ручные матрицы Android/v3 и релизный APK. Репетиция восстановления ограничена синтетическим стендом.
- **Физически недоступно.** Приёмка M1–M8/L1–L4 остаётся открытой.

Исходная потребность по всем группам готова для следующего шага — сопоставить её с доступным остатком единственного участка замеса. Запрос складу, выдача зависимых операций, запуск, факт расхода и выпуск остаются открытыми. Положительный подбор полуфабриката после выпуска и требуемого ОТК остаётся обязательным.

### Репетиция восстановления C2.1.7 по A8.5

Использованы точные сборки `714269684e8edf7dbc1a2ce3d215ee6493d59ac1` и `0a1d13543b6184700ce0b3399cdb80ea18ae5759` на изолированном HTTPS/PostgreSQL с ограниченной ролью. [A8.5](05_DECISION_LOG.md) · [PR №31 и CI](https://github.com/LHONE-mf/Production-MF_V2/pull/31)

| Граница | Результат |
| --- | --- |
| До допуска записей | Строгая сборка приняла прежний подписанный ECDSA v3 и проверенный архив. Запрос создания карты с `recipeBasis` получил 400 без изменения контрольных сумм. Возврат к старой точке допускается только до открытия приёма и при доказанном отсутствии записей после точки копии. |
| После допуска | Совместимая сборка приняла ещё один прежний подписанный v3, прочитала и повторила старую квитанцию, сохранила точные байты архива, приняла карту и утверждённое ПЗ. Старый клиент прочёл и повторил черновик, отредактировал карту и ПЗ без поля, при этом обе новые версии сохранили основание и расчёт 50 г. |
| Восстановление | После остановки приёма выполнен `pg_dump` → `pg_restore` в отдельную базу. Полный совместимый сервер `0a1d13543b6184700ce0b3399cdb80ea18ae5759`, штатный мигратор, прежний идентификатор среды и ключи прошли проверку. Повтор команды и чтение прежней v3-квитанции, архива и расчёта прошли без изменения контрольных сумм. |
| Строгая сборка после записи | Только на отдельной одноразовой копии: GET увидел поле, повтор POST с полем получил 400 без изменений, а запись старой формы без поля создала новую версию без основания. `7142696` исключён как цель для записи после допуска. Основная тестовая база сохранила контрольные суммы. |

- **Пройдено.** SHA-256 до и после восстановления совпал для оригиналов, квитанций команд и событий, карт, ПЗ, проекций, складских позиций, движений и резервов. Оригиналы `b94eccb12fcca0488f56e3612527582f8f8e45e48669abab5a4db9305273ed5f`, квитанции команд `3ede81f871fef49cddd1c26108337aebf64e117f852b9e86df3004cde763acfb`, снимки ПЗ `5d3fffeddea3e32cd1b81565ecdf9597513095012b7cfa41432e75a79a83c2cf`. Контракт поправлен только в описании `PrivateOrderPlan`.
- **Не пройдено.** Старый бинарник несовместим с записью после появления нового поля. Это проверенное ограничение восстановления.
- **Пропущено.** Несвязанные ручные Android/v3, реальные среды и релиз.
- **Физически недоступно.** M1–M8/L1–L4 и проверка реального окна обслуживания остаются открытыми.

После допуска сохранять все принятые записи и обязательные файлы, использовать совместимую сборку с полной копией или совместимое исправление. Если дефект присутствует и в проверенной совместимой сборке, приём остаётся закрытым до исправления и повторной проверки на копии. Репетиция не открывает эксплуатационный приём.

### Базовая масса в веб-форме техкарты

Код `c3c32085fbde2e1aac39353222e0157d0d2b9619`. Кандидат fast-forward на принятый [PR №31](https://github.com/LHONE-mf/Production-MF_V2/pull/31) `71d089480cb126ed9fef16347a37d6515f0254d1`. [Стек веб-среза](https://github.com/LHONE-mf/Production-MF_V2/compare/docs/c2-1-7-recipe-basis...feat/c2-1-7-web-recipe-basis)

Форма техкарты вводит базовую массу и единицу вместе и отправляет штатное поле `recipeBasis` при сохранении версии. Историческая карта без основания сохраняет пустые поля. Если текущая версия уже имеет основание, при подготовке новой версии из старого снимка без основания нужно задать его явно. При выборе действующей карты сервер фиксирует её основание в утверждённом ПЗ. Согласованная граница A8.5 сохраняется.

- **Пройдено.** Chromium через изолированный HTTPS/PostgreSQL с ограниченной ролью: ввод 1 кг, публикация карты, создание и утверждение ПЗ на 0,5 кг в вебе, 50 г через действующий REST. Новая карта на 2 кг сохранила исходные версии и расчёт старого ПЗ. Черновик v3 не содержал нового поля, чтение и изменение чужой организации получили 404. Склад и резервы без дельты. Typecheck, build, deslop и `git diff --check` прошли. C1 привязан в PR.
- **Не пройдено при первом локальном запуске.** Проверка чужой организации началась до завершения входа. Повтор с ожиданием активной сессии прошёл.
- **Пропущено.** Отдельный C0 при сохранении REST-контракта, ручные Android/v3 и релизный APK.
- **Физически недоступно.** M1–M8/L1–L4 и реальное окно обслуживания остаются открытыми.

Отдельный срез ниже показывает исходную потребность в утверждённой веб-карточке. Запрос складу и положительный подбор выпущенного полуфабриката остаются открытыми.

### Исходная потребность в веб-карточке ПЗ

Код `542dbebb7829b1ee99b872ee25c46366ff7ed6b7`. База и кандидат — принятый [PR №32](https://github.com/LHONE-mf/Production-MF_V2/pull/32) `19b8e1f430b679a76ccc4dfa3c58b5ea24a1e13d`. [Стек веб-среза](https://github.com/LHONE-mf/Production-MF_V2/compare/feat/c2-1-7-web-recipe-basis...feat/c2-1-7-web-raw-demand)

Сразу после сводки текущей утверждённой версии начальник и технолог видят исходную потребность из действующего GET. Клиент сохраняет строковое количество и единицу сервера. При 409 показывает причину, при отказе доступа скрывает строки. Ответ сверяется с ПЗ и версией, при смене карточки или сессии запрос отменяется. Обновление карточки снимает показ прежних строк на время проверки.

- **Пройдено.** Chromium на синтетическом HTTPS/PostgreSQL с ограниченной ролью: 50 г для начальника и технолога, загрузка, старая версия без основания, непредставимая десятичная дробь и устаревшая версия. Запоздалый ответ А после Б и смены сессии не показал старые строки. Проверены 401 после отзыва и 404 для чужой организации, склад и резервы без дельты. Typecheck, сборка, deslop и `git diff --check` прошли. C1 и C0 привязаны в PR. C0 запускается штатно из-за журнала решений.
- **Не пройдено в первом локальном прогоне.** Селектор формы смены пароля технолога не нашёл поле. Повтор со штатным полем и подтверждением пароля прошёл.
- **Пропущено.** Несвязанные ручные Android/v3 и релизный APK.
- **Физически недоступно.** Приёмка M1–M8/L1–L4 остаётся открытой.

Андрей уточнил, что один участок соответствует одной комнате. Для зачёта берутся складские места участка операции в той же организации. Округление и момент запроса остаются открытыми. [Журнал решений](05_DECISION_LOG.md)

### Участок как комната

Текущий `candidate/phase-i` продвинут fast-forward на принятый [PR №35](https://github.com/LHONE-mf/Production-MF_V2/pull/35) `f18324c54f51edf6336a6a09ff205c8df75c35cc` после независимого ревью, [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47778847934) и [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47778847877).

По §9.2–9.3, №49 и уточнению Андрея от 7 декабря складские места одного участка относятся к одной комнате. Штатная связь `stock_positions → locations → workshop_id` в пределах организации определяет область будущего зачёта. Веб- и Android-потребителей отдельного GET/PUT в открытом стеке нет. Маршруты и их OpenAPI-схема сняты. Штатный мигратор отзывает у прикладной роли доступ к исторической таблице и сохраняет миграцию 016, факты, квитанции и аудит. [Журнал](05_DECISION_LOG.md) · [REST](22_C0_OPENAPI.yaml)

- **Пройдено.** PostgreSQL с ограниченной ролью 26/26, чистая установка, проверка штатного API и отсутствие снятых маршрутов. В изолированном HTTPS принятый сервер №34 записал приход, историческое закрепление, квитанцию и аудит. После перехода на исправленную сборку оба прежних метода вернули 404. Сравнение записей до и после подтвердило сохранность факта, квитанции, аудита, оригинала прихода, мест, позиций, движений, резервов и строк миграций. Отдельная восстановленная копия приняла штатный мигратор №34 и вернула прежнюю квитанцию без второй записи. Повторный переход на исправление закрыл доступ роли к таблице. Прошли сборка сервера, typecheck, deslop, OpenAPI, C0 DDL и `git diff --check`. Штатные C0/C1 отслеживаются в PR.
- **Не пройдено.** Итоговых локальных отказов нет. Прежний GET/PUT возвращает ожидаемый 404.
- **Пропущено.** Формула зачтённого остатка и дефицита, запрос складу, ручные браузерные и Android-матрицы, релизный APK.
- **Физически недоступно.** M1–M8/L1–L4 и проверка реального окна обслуживания. Положительный подбор подтверждённого выпуска после требуемого ОТК остаётся критерием Phase I.

### Стадия замеса в утверждённом ПЗ

[PR №36](https://github.com/LHONE-mf/Production-MF_V2/pull/36), код `608a9116d22a575c2ce7b7bcbd1c423184478b54`, поверх принятого кандидата `f18324c54f51edf6336a6a09ff205c8df75c35cc`. Стадия замеса задаётся точной ссылкой на существующую стадию, по той же схеме именования, что у явных зависимостей. Ссылка разрешена только для плана с замесом. При направлении через REST передаётся `mixingStage`, при правке новой версии — `plan.route.mixingStage`. Это серверное поле снимка. Схема личного черновика и signed v3 сохранена. При правке старым клиентом и при копировании плана с замесом ссылка наследуется. [REST](22_C0_OPENAPI.yaml)

В карточке `routeConfirmation.mixingOperation` содержит идентификаторы операции и участка из подтверждённого маршрута текущей утверждённой версии. Для старого снимка без ссылки или новой версии без подтверждения это поле отсутствует. История и исходный GET потребности сохраняются.

- **Пройдено.** PostgreSQL с ограниченной ролью 26/26. Изолированный HTTPS подтвердил точный выбор второй стадии при двух участках, отказы для неизвестной или неоднозначной стадии и для плана без замеса, сохранение ссылки при копировании и запросе старого клиента, исчезновение подтверждения при смене версии. Исходные 137,5 г, оригинал события, исторический снимок и склад сохранены. OpenAPI с проверкой signed v3, сборка сервера, typecheck, deslop и `git diff --check` прошли. Штатные C0/C1 привязаны к head PR.
- **Не пройдено.** Начальная регрессия теста маршрута ожидала нулевое число квитанций после добавления отдельного сценария. Проверка теперь относится к конкретному ПЗ и сверяет дельту, итоговый прогон прошёл. Совместимость прежней сборки `f18324c` с записью по новому контракту не подтверждена и опровергнута на одноразовой копии.
- **Пропущено.** Зачёт остатка, дефицит, запрос складу, резервы, ручные браузерные и Android-матрицы, релизный APK.
- **Физически недоступно.** M1–M8/L1–L4 и реальное окно обслуживания. Положительный подбор полуфабриката после выпуска и требуемого ОТК остаётся открытым.

**Граница A8.5 перед допуском записей.** На отдельной копии `f18324c` отклонил правку с новым полем. Правка прежним запросом на том бинарнике создала новую версию без ссылки и сохранила старый снимок. Этот бинарник исключён как цель записи после допуска поля. На другой восстановленной копии совместимая сборка с кодом этого PR через штатный мигратор прочла подтверждённый участок и исходную потребность. Снимки, оригиналы, квитанции, операции и складские позиции совпали по контрольным суммам. После допуска сохранять все принятые записи и восстанавливаться совместимой сборкой с полной согласованной копией.

Следующий шаг после ревью — сопоставить потребность всех групп утверждённого ПЗ с доступным остатком участка из `mixingOperation` через существующую складскую проекцию.

### Предварительный дефицит на участке замеса

Код `4440259def0d33034cf3aa3f83d387eaebeb554b`. `candidate/phase-i` продвинут fast-forward до принятого [PR №36](https://github.com/LHONE-mf/Production-MF_V2/pull/36) `9d81aa52095fade023631b8c2f156c452cf7551f` с [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47782315445) и [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47782315434/attempts/2). Для записей с новой ссылкой действует граница A8.5 выше. [Стек среза](https://github.com/LHONE-mf/Production-MF_V2/compare/docs/c2-1-7-mixing-stage-gap...feat/c2-1-7-material-shortfall)

По §9.2–9.3 и №49 новый GET `/api/v1/production-orders/{orderId}/raw-material-shortfall` берёт потребность всех групп из текущего утверждённого снимка. Участок определяется подтверждённой операцией замеса. Зачёт ограничен потребностью и использует действующий доступный остаток нужного материала на всех местах этого участка в той же организации. Потребность и складская позиция используют единицу одной позиции номенклатуры. Точное сравнение и вычитание выполняются в PostgreSQL numeric. При отсутствии необходимых данных возвращается 409. Исходный GET потребности сохраняет прежний ответ. [REST](22_C0_OPENAPI.yaml)

- **Пройдено.** Изолированный HTTPS и PostgreSQL под ограниченной ролью. Потребность по двум группам 10 кг, доступно 2 кг на двух местах участка, дефицит 8 кг. Проверены другой материал, соседний участок, одноимённый артикул другой организации, резерв, ожидание ОТК, срок годности и отказ по роли или организации. После пополнения зачтены 10 кг, дефицит 0. Позиции, движения и резервы сохранились. PostgreSQL 26/26, включая отказ без подтверждения текущей версии, сборка сервера, typecheck, OpenAPI, deslop и `git diff --check`. Штатные C0/C1 привязаны к PR.
- **Не пройдено.** Итоговых локальных отказов нет.
- **Пропущено.** Клиентский интерфейс, запрос складу, резервирование и списание, отдельные ручные клиентские матрицы и релизный APK.
- **Физически недоступно.** M1–M8/L1–L4. Положительный подбор после выпуска и требуемого ОТК остаётся открытым.

### Выбор стадии замеса в веб-форме ПЗ

Код `f1374b2df4f55381ef32f9753e1e2e9b765a7e6d`. Кандидат продвинут fast-forward до принятого [PR №37](https://github.com/LHONE-mf/Production-MF_V2/pull/37) `6843136bace40f79e0b4b12a7d9b7664effde72a` после [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47821740510) и [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47821740678). [Стек среза](https://github.com/LHONE-mf/Production-MF_V2/compare/feat/c2-1-7-material-shortfall...feat/c2-1-7-web-mixing-stage)

В карточке ПЗ действие «Изменить требования» позволяет выбрать стадию замеса из строк редактируемой версии. Ссылка уходит через действующий `POST /versions` в `plan.route.mixingStage` и видна в сводке версии. Дальше используются обычное утверждение и подтверждение маршрута. Личный черновик и signed v3 сохраняют прежнюю схему.

- **Пройдено.** Chromium с доверенным CA и изолированный HTTPS/PostgreSQL с ограниченной ролью. Технолог выбрал вторую из двух существующих стадий без значения по умолчанию, сохранил и утвердил версию. Начальник подтвердил маршрут, действующий GET вернул 10 кг потребности, 2 кг зачтено, 8 кг дефицита. Исторический снимок сохранился, чужая сессия получила 404, склад без дельты. Build, typecheck, deslop и `git diff --check` прошли. C1 привязан к PR.
- **Не пройдено в промежуточных прогонах.** Уточнены селектор теста и настройки временного хранилища CA для Chromium и Playwright. Итоговый прогон прошёл.
- **Пропущено.** C0 при сохранении контракта, отдельный показ дефицита, ручные клиентские матрицы и релизный APK.
- **Физически недоступно.** M1–M8/L1–L4. Положительный подбор полуфабриката после выпуска и требуемого ОТК остаётся открытым.

Следующий срез после ревью — показать существующий GET дефицита рядом с исходной потребностью текущей утверждённой версии.

### Предварительный дефицит в веб-карточке

Код `bdac0cd95d7a80ba15e015a536e29e19b475f436`. Кандидат продвинут fast-forward до принятого [PR №38](https://github.com/LHONE-mf/Production-MF_V2/pull/38) `c1b88f3d0ef19ebe5dac11ed9d01552bffc5721d` после Chromium, независимого ревью и [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47824775331). [Стек среза](https://github.com/LHONE-mf/Production-MF_V2/compare/feat/c2-1-7-web-mixing-stage...feat/c2-1-7-web-shortfall)

В существующем разделе исходная потребность и предварительный дефицит читаются штатными GET. Зачтённый остаток и дефицит показаны в строке материала в единице сервера. При отсутствии актуального подтверждения исходная потребность остаётся видна вместе с причиной отсутствия дефицита. Смена карточки, версии или сессии снимает старый результат. Обновление карточки читает сервер заново.

- **Пройдено.** Chromium с доверенным CA, изолированный HTTPS/PostgreSQL с ограниченной ролью. Начальник и технолог увидели 10/2/8 кг, соседний участок исключён. После пополнения и обновления показано 10/10/0 кг. Без маршрута показана потребность и причина отказа. Удержанные ответы старого ПЗ, прежней версии и чужой сессии не появились. Складские позиции, движения и резервы без дельты. Build, typecheck, deslop и `git diff --check` прошли. C1 отслеживается в PR.
- **Не пройдено.** Функциональных отказов в итоговой проверке нет.
- **Пропущено.** C0 при сохранении REST-контракта, запрос складу, ручные Android-матрицы и релизный APK.
- **Физически недоступно.** M1–M8/L1–L4. Положительный подбор выпущенного полуфабриката после требуемого ОТК остаётся открытым.

### Первый запрос материалов на склад

Код `2bb826c48efd92c3c8ce48a8d16bd993bf59c1f7` поверх принятого [PR №39](https://github.com/LHONE-mf/Production-MF_V2/pull/39) `1187d2e0f1a8cf2f2c490b2de38eb3a9290ccf7f`. [Стек среза](https://github.com/LHONE-mf/Production-MF_V2/compare/feat/c2-1-7-web-shortfall...feat/c2-1-7-material-request)

Андрей утвердил явную отправку мастером при подготовке замеса. Штатная сессия мастера своего участка читает и впервые создаёт запрос для выданной операции замеса текущей утверждённой версии через GET/POST `/api/v1/production-orders/{orderId}/material-request`. Сервер сохраняет точный положительный дефицит в единицах номенклатуры, автора, версию, операцию, квитанцию и аудит. При нуле возвращается 409. Повтор исходного ключа возвращает квитанцию при действующем доступе. Новый ключ для той же операции получает 409. Целые упаковки относятся к выдаче. [Журнал](05_DECISION_LOG.md) · [REST](22_C0_OPENAPI.yaml)

- **Пройдено.** HTTPS/PostgreSQL с ограниченной ролью и синтетическими сессиями одобренных устройств. При 10 кг потребности и 2 кг доступно мастер запросил 8 кг. Проверены отсутствие выдачи, устаревшая версия, чужой участок и организация, отказ оператору, конкурентные 201/409, возврат квитанции после пополнения и ноль без запроса. Склад, движения и резервы сохранились. PostgreSQL 26/26, чистая установка и обновление 016 → 017, восстановленная копия сохранила запрос, аудит, квитанции и склад. Сборка, deslop, OpenAPI и C0 DDL прошли. Штатные C0/C1 отслеживаются в PR.
- **Не пройдено.** Первая проверка C0 выявила внешний ключ без области организации. После исправления повтор прошёл. Мигратор 016 штатно отклоняет 017. По A8.5 после принятия заявок использовать совместимую сборку и сохранять все записи.
- **Пропущено.** Интерфейсы, повторные заявки с новым жизненным циклом, отмена, права кладовщика на чтение или обработку, упаковки, резерв и выдача.
- **Физически недоступно.** M1–M8/L1–L4 и окно службы. Положительный подбор после выпуска и требуемого ОТК остаётся открытым.

### Запросы материалов на экране «Склад» — первый срез C2.1.8

Андрей подтвердил общий склад и одного кладовщика на все участки. GET `/api/v1/inventory/material-requests` по действующей веб-сессии кладовщика возвращает сохранённые запросы его организации, включая запросы участков без закрепления кладовщика. Экран «Склад» показывает номер ПЗ, участок, время и точное запрошенное количество. [Журнал](05_DECISION_LOG.md) · [REST](22_C0_OPENAPI.yaml)

Открытие запроса раскрывает уже прочитанные строки с точными количествами. Андрей согласовал запуск предложения только по кнопке «Подобрать упаковки». Предложение не выдаёт упаковки и не меняет запрос или складской учёт. Источник предложения — места существующего участка «Склад» в организации кладовщика. Сервер использует исходное количество подтверждённого прихода и действующие проверки качества и резерва. Кнопка показывает подходящие упаковки по материалам; выбор партии и комплекта остаётся за кладовщиком. При отсутствии или неоднозначности склада отображается причина. [Журнал](05_DECISION_LOG.md)

### Выбор упаковок перед выдачей — C2.1.8

После справочного подбора кладовщик отмечает целые упаковки. Проверка доступности читает текущие варианты. Явное подтверждение отправки повторно проверяет актуальный ПЗ, упаковки и качество в транзакции. Миграция 018 сохраняет отдельное движение отправки и ID передачи каждой упаковки, уменьшает физический остаток исходной позиции склада и сохраняет идентичность упаковки и партии. Участок берётся из операции. Остаток комнаты появляется после отдельной приёмки, когда получатель подтверждает фактическое место. [Журнал](05_DECISION_LOG.md) · [REST](22_C0_OPENAPI.yaml)

### Первый запрос из Android — серверный признак

[Черновик PR №41](https://github.com/LHONE-mf/Production-MF_V2/pull/41), код `52e0e299e044c6eaec2567911cc3bb9354048326`. База и кандидат — принятый [PR №40](https://github.com/LHONE-mf/Production-MF_V2/pull/40) `57a6c062fb5cb262d85d107f548ed9557c875fb2`. Действующий GET запроса возвращает `404/not_found` и при отсутствии записи, и за пределами доступа. Для строк мастера на своём участке GET очереди теперь добавляет `materialRequestApplicable: true` к выданной операции явно указанной стадии замеса текущей утверждённой версии. Один запрос PostgreSQL для видимых строк и проверка GET/POST используют общий предикат. Поле не зависит от величины дефицита и от наличия квитанции. Ограничения версии, техкарты и расчёт дефицита проверяются штатно при отправке. [REST](22_C0_OPENAPI.yaml)

- **Пройдено.** Изолированный HTTPS/PostgreSQL с ограниченной ролью подтвердил признак до и после запроса на 8 кг и при нулевом дефиците. У оператора, начальника и неприменимой строки поля нет. Чужой участок и организация по-прежнему получают 404. Проверены повтор, конкурирующий ключ и отсутствие дельты позиций, движений и резервов. Сборка сервера, typecheck, OpenAPI, deslop и `git diff --check` прошли. Штатные C0/C1 отслеживаются в PR.
- **Не пройдено.** Итоговых локальных отказов серверного среза нет.
- **Пропущено.** Android-кнопка, показ квитанции, адресные JVM и instrumentation нового действия. Готовность Android не заявлена.
- **Физически недоступно.** M1–M8/L1–L4. Положительный подбор выпущенного полуфабриката после требуемого ОТК остаётся открытым.

### Первый запрос из Android — клиент

Клиентский коммит `2089d3579e2917394e569ffee080870dbc3b0ff3` в том же [черновике PR №41](https://github.com/LHONE-mf/Production-MF_V2/pull/41). Мастер открывает запрос из применимой строки очереди. Диалог читает существующую квитанцию, сверяет её с ПЗ, версией, операцией и участком и показывает серверные количества и единицы. Отправка явная. После потери ответа исходный ключ и версия остаются в памяти для ручного повтора в том же контексте. Общий `404/not_found` отображается как отсутствие подтверждённой квитанции. Полномочия и дефицит проверяет POST.

- **Пройдено.** `git diff --check`, адресная сверка клиентского diff и контракта по deslop. Для Kotlin применена ручная проверка. Серверный признак ранее прошёл C0 47882235138 и C1 47882235117 на `fa789d3`.
- **Не пройдено.** Локальный Android JVM остановился до тестов: Gradle Wrapper не смог загрузить Gradle 8.11.1 даже с доступным для записи `GRADLE_USER_HOME`. Итоговый C1 проверяется на head PR.
- **Пропущено.** Повтор C0 для клиентского diff без изменения REST. Адресная instrumentation нового действия ещё нужна.
- **Физически недоступно.** В Cloud отсутствует `/dev/kvm`. M1–M8/L1–L4 и положительный подбор выпущенного полуфабриката после требуемого ОТК остаются открытыми.

Адресная instrumentation добавлена в коммите `24315dcc278d38a6c27bee444cf65edef1ace681` в существующий прогон `OperatorQueueTest.kt`. Штатный CI использует синтетический HTTPS/PostgreSQL с ограниченной ролью. Прокси удерживает первый ответ 201 после фиксации запроса. Тест выключает Wi-Fi, проверяет ручной повтор с тем же ключом и телом, читает квитанцию на 8 кг при потребности 10 кг и остатке 2 кг и проверяет её отсутствие после потери участка и смены сотрудника. CI сверяет одну запись запроса, один аудит и снимки позиций, движений и резервов до и после.

- **Пройдено.** `git diff --check`, `node --check` для фикстуры и прокси, `bash -n` для CI. [C0 клиентского SHA](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47885680484) зелёный.
- **Не пройдено.** Результат исполнения нового Android-сценария на момент передачи ещё не подтверждён.
- **Пропущено.** Повтор локального Gradle и дублирующий запуск CI исходного SHA.
- **Физически недоступно.** Android-эмулятор в текущем Cloud без KVM, физическая приёмка M1–M8/L1–L4.

Правка P2 в `5ff485024cb5a4b54c3f57318e75ecbfc2ccb5d8` снимает блокировку «Закрыть» и системной кнопки «Назад» при потерянной квитанции. Ключ и контекст повтора остаются в памяти открытой очереди до явного повтора или потери контекста. При уходе с экрана они освобождаются. Повтор из заново открытого диалога использует исходное тело. Тест расширен закрытием через «Назад» без Wi-Fi, возвратом к той же операции и отдельной проверкой штатного выхода без связи. Локально прошёл `git diff --check`. Компиляция и результат нового Android-сценария ожидаются в штатном C1.

На `164fea2` [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47886791524), server-web и изолированная HTTPS-установка прошли. [Android job](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47886791586/job/146865916683) собрал клиент и завершил первый набор без падений, но во втором наборе `OperatorQueueTest` упал до SQL-сверок. Стек показывает, что стандартный для Compose 1.8.0 `UnconfinedTestDispatcher` обработал snapshot-уведомление после асинхронного возобновления на `DefaultDispatcher-worker-4`. Тестовый кадр применил изменение текста и запросил layout вне main. Точное действие сценария в стеке отсутствует. В правке правило только этого класса использует `StandardTestDispatcher`, чтобы возобновления выполнялись при обработке тестовых часов на UI-потоке. Assertions, сервер и клиентский код не менялись. `git diff --check` прошёл.

На `ada382a025d73a6b380eebd655d020699f653dcc` [C0 47890485484](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47890485484) прошёл. В [C1 47890485540, Android job 146879073873](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47890485540/job/146879073873) job стартовал в 18:25:44 UTC с лимитом 20 минут. Сборка и первый набор Android завершились успешно в 18:36:17 UTC, а серверный сценарий в этом наборе пропускается по дизайну. Второй набор запускается отдельным `adb shell am instrument -w` с фикстурой HTTPS/PostgreSQL и без отдельного тайм-аута. В 18:45:54 UTC лог показал только имя класса и отмену, без итога тестов и SQL-сверок. Время согласуется с исчерпанием лимита job. Место остановки внутри сценария и влияние `StandardTestDispatcher` не установлены.

Для одного диагностического прохода второй набор выводит статусы `am instrument -w -r` и получает отдельный лимит 240 секунд. Бюджет Android job — 25 минут, чтобы успеть напечатать диагностику. При отказе искать последнюю отметку `MFQueueTest stage=`, статус инструмента (`124` при тайм-ауте) и строки `Queue receipt` с кодами ответов. Логи прокси ограничены известными тестовыми метками и HTTP-статусами. Проверки выхода без Wi-Fi, исходного ключа и SQL остаются обязательными. Прошли `bash -n` и `git diff --check`. Результат диагностики ожидается в C1. Менять планировщик только после локализации остановки.


Диагностический [C1 47897782195, Android job 146904913313](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47897782195/job/146904913313) на `d3d192e673ab9a1a09926c1b8d7e77c7adbd1b2e` достиг отдельного лимита с кодом 124. После `fixture loaded` и `device setup` новых этапов нет. Блок начинается с `type("HTTPS-адрес", origin)` и заканчивается подтверждением устройства. Сценарий запроса, Wi-Fi-повтор и SQL-сверки не достигнуты.

В исходниках Compose UI Test 1.8.0 `waitUntil` проверяет время после выполнения предиката. Предикат в `type` синхронно читает semantics, затем отдельно выполняются прокрутка и ввод. Отметка перед блоком не определяет, застрял ли вызов semantics, ввод или последующее действие. Без стека заблокированных потоков смена планировщика не обоснована. Следующий адресный шаг при возобновлении — снять стеки main и instrumentation с процесса теста до тайм-аута и сопоставить их с отметками до и после чтения semantics, прокрутки и ввода первого поля. Сохранять все серверные проверки. Этот checkpoint не запускает CI.


#### PR №41 — серверный Android-сценарий на штатном планировщике

На контрольной точке `dd16c7da3ec99fcf3b0ffca3418eb5423b12a889` [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47902799612), server-web и изолированная установка прошли. [Android instrumentation](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47902800306/job/146919911430) остановился на кнопке «Подключиться» после ввода адреса и UUID организации. Поток теста ждал `performScrollTo → waitForNextChoreographerFrame → Espresso.onIdle → FutureTask.get`. UI-поток был в `nativePollOnce`. Это наблюдавшееся ожидание. Причина отсутствия завершившего кадра остаётся неизвестной.

В Compose UI Test 1.8.0 прокрутка синхронизируется с Choreographer и Espresso при чтении элемента. Серверный сценарий теперь управляет установленным приложением через системный `UiAutomation`. Приложение выполняет Compose на обычном планировщике Android. Отдельная проверка запоздалого результата при смене сессии сохраняет Compose-правило со `StandardTestDispatcher`. Оба теста обязательны для запуска с фикстурой. Изменения ограничены тестом и тестовой обвязкой, миграций нет.

| Контракт | Свидетельство в тесте |
| --- | --- |
| №49 и решение C2.1.7 от 7 декабря | Кнопка в очереди мастера, ноль POST до явной отправки, в квитанции 8 кг из 10 − 2. Сервер отклоняет чтение этой квитанции оператором. |
| A5.4 и A5.17–A5.18 | Прокси получает 201 и удерживает ответ после записи. Проверяются «Назад» без Wi-Fi, ручной повтор с исходными ключом и телом, совпадение квитанции, отзыв участка и вход другого сотрудника после выхода без Wi-Fi. |
| A4.1 и A8.4 | После instrumentation SQL требует один запрос, один аудит и совпадение снимков складских позиций, движений и резервов. |

- **Пройдено локально.** `:app:testDebugUnitTest` (5/5), `:app:assembleDebugAndroidTest`, `node --check` для прокси и фикстуры, `bash -n` для Android-обвязки и `git diff --check`.
- **Ограничения.** В Cloud нет KVM. Независимое ревью остаётся открытым. Ручная приёмка M1–M8/L1–L4 и положительный подбор полуфабриката остаются открытыми.
- **Проектные Skills.** Обнаружены три `SKILL.md`, сверены метаданные и ссылки на файлы. Вручную применены `mf-contract-check` и `mf-offline-sync-check`, для `mf-safe-migration-release` проверена граница применимости. CLI не смог открыть базу состояния в текущей среде, поэтому автоподхват не подтверждён. Прочитан актуальный README deslop-please, проверен адресный diff. Бинарник deslop-please локально недоступен. [Правила проекта](../AGENTS.md) · [Репозиторий deslop-please](https://github.com/deterministic-machines/deslop-please)

Код Android-проверки `97d37fff3a60f418a12e549928dc3fe28a8b5a0d`. [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47952916817) прошёл. В первой попытке [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47952917136/attempts/1) прошли server-web, установка и проверка политики артефактов. Android остановился в существующем `ServerFlowTest`. после попытки доставки ожидающего прихода снимок склада содержал `[]` вместо `[1.5, 2]`. Набор C2.1.7 не стартовал. Поскольку тот же общий Android-набор прошёл на `dd16c7d`, отдельно повторён Android job для проверки воспроизводимости. [Первая попытка Android](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47952917136/job/147095402724) · [Повтор](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47952917136/attempts/2)

Во второй попытке C1 оба теста с серверной фикстурой выполнились (`OK (2 tests)`). Обычный Android-набор пропускает эти два теста без фикстуры. Подтверждены явная отправка дефицита 8 кг, закрытие через «Назад» без Wi-Fi, повтор с исходными ключом и квитанцией, потеря участка и смена сотрудника. SQL на изолированном PostgreSQL подтвердил один запрос, одну запись аудита и совпадение снимков складских позиций, движений и резервов. Проверка восстановления Room в этой попытке тоже прошла. [Android job второй попытки](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47952917136/job/147101722525)

На `d57a241a8ed2d2b9f4cf070d7bbf22d7d04e0df8` прошли [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47956930760) и [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47956930750). В [логе Android](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47956930750/job/147109140007) зафиксированы `OK (2 tests)` с серверной фикстурой и итоговые SQL-сверки. Этот прогон считал только завершённые ответы до нажатия. Он мог пропустить ранний POST, пока тот ещё выполнялся.

После замечания ревью прокси считает входящие POST запроса материалов сразу после получения заголовков, до чтения тела и обращения к серверу. Android проверяет ноль входящих POST до отправки и ровно один до ручного повтора. Квитанция 201 по-прежнему подтверждается отдельно. Локально прошёл `node --check`. Проверка через HTTPS подтвердила ноль на старте и один входящий POST при частично переданном теле и пустом списке квитанций. Штатный прогон с Android, PostgreSQL и ограниченной ролью отслеживается во вкладке [Checks PR №41](https://github.com/LHONE-mf/Production-MF_V2/pull/41/checks).

Следующий шаг для приёмки — независимое ревью diff [PR №41](https://github.com/LHONE-mf/Production-MF_V2/pull/41). Физические испытания и интеграция в кандидата требуют отдельного подтверждения.

### Веб-выдача начальной операции

Начальник открывает текущую утверждённую версию ПЗ с подтверждённым маршрутом и выдаёт начальную операцию на указанный в маршруте участок. Веб использует штатную PUT-команду с базовой версией, отображает серверную квитанцию и обновляет список участка. Веб-подтверждение маршрута проверено отдельно в следующем срезе.

Chromium с доверенным синтетическим CA и PostgreSQL под ограниченной ролью подтвердил появление выданной операции в очереди. При смене версии после открытия ПЗ сервер вернул 409. Проверены одна выдача, одна запись аудита и нулевая складская дельта. Кандидат остаётся закреплён на ранее проверенном SHA до приёмки веб-среза.
После актуальной квитанции веб открывает очередь участка из ответа сервера. Адресная регрессия в Chromium на изолированном HTTPS/PostgreSQL с ограниченной ролью подтвердила переход из очереди А в очередь Б с новой строкой. Запоздалый ответ А не заменил очередь Б.


### Веб-подтверждение маршрута

Код `4614afdb6f3e17096247df279b7cca1c9a0bcc5a`, [стек поверх PR №25](https://github.com/LHONE-mf/Production-MF_V2/compare/feat/c2-1-6-web-issue...feat/c2-1-6-web-confirm-route). Проверенный кандидат продвинут fast-forward до `7d05b7db4d7513d4dc29f30726ecbae0321947fd`. Новый срез ожидает ревью.

- **Пройдено.** Chromium на изолированном HTTPS с доверенным CA и PostgreSQL с ограниченной ролью. Две стадии с явной связью и выбором участков. Подтверждение, повтор с прежним ключом после потери ответа, выдача только начальной стадии и строка в нужной очереди. В базе одно подтверждение, одно ребро и одна выдача, без складской дельты. Снимок без поля зависимостей заблокирован в форме. Замена версии после открытия дала 409. `npm run build`, `npm run typecheck --workspace web` и `deslop-please --lang typescript` прошли.
- **Упало.** В итоговых локальных проверках отказов нет. Итоги штатного CI публикуются в PR.
- **Пропущено.** Ручная матрица подписанных событий и отдельная сборка APK.
- **Физически недоступно.** Windows Test и M1–M8/L1–L4.

Поправка ревью PR №26: выбор ПЗ сразу снимает право применения результата с предыдущей карточки. Результат сверяется с намерением выбора, текущим ПЗ и версией в рамках сессии. Chromium подтвердил, что позднее перечитывание А не заменяет выбранное Б, а повторное открытие А показывает сохранённый маршрут и даёт выдать начальную операцию.

Следующий шаг — адресное ревью переноса явных связей, привязки к сессии и версии и повторного чтения карточки после квитанции. Положительный подбор выпущенного полуфабриката с допуском ОТК, если он требуется, остаётся критерием Phase I.

### Чтение общей очереди мастером в Android

[PR №27](https://github.com/LHONE-mf/Production-MF_V2/pull/27) поверх принятого PR №26 `34ff74678788d4f1e8ae86fa1f094f2f7cfeb9e9`. Мастер открывает общую очередь через существующий Android-вход и `GET /operations` своего закреплённого участка. Свежий профиль проверяется до чтения и повторно перед показом списка мастеру. Личные назначения запрашиваются только в ветке оператора. Экран и запросы сбрасываются при смене сотрудника или участка, при потере доступа строки скрываются. Серверные роли, API и правила работы по Wi-Fi сохраняются. [Контракт REST](22_C0_OPENAPI.yaml) · [Уточнение №71](05_DECISION_LOG.md)

В штатный эмуляторный сценарий включены вход мастера, показ общей очереди, серверный отказ для чужого участка и личного API, отзыв закрепления и возврат к персональной отметке оператора. HTTPS и PostgreSQL используют синтетические данные и ограниченную прикладную роль. Синтаксис фикстуры, `git diff --check` и deslop для TypeScript прошли. Kotlin проверяется сборкой и тестами C1; итог и точный SHA в PR. Отдельный физический запуск, Windows Test и физическая приёмка остаются открытыми.

**Следующий шаг** — подготовить видимые мастеру границы приоритетов и перестановку соседних операций. Для ревизии нужен полный `GET /api/v1/operations?workshopId=…` без фильтра `orderId`: ответ использует схему `WorkshopQueueEntry` и заголовок `X-Queue-Revision`. В краткой строке нет приоритета, поэтому границы нельзя выводить из соседства. Существующий PATCH принимает эту ревизию, `Idempotency-Key`, причину и индекс соседней строки с нуля. [OpenAPI](22_C0_OPENAPI.yaml)

Начальная точка Android-проверки — [OperatorQueueTest.kt](../android/app/src/androidTest/java/ru/productionmf/v2/OperatorQueueTest.kt), сценарий `signedInStaffSeeOnlyTheirCurrentWorkshopQueue`. Кандидат продвинут до принятого `0926d0284c58bf94909ad476b142557cb927be9c`, [C1 прошёл на второй попытке](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47681466055/attempts/2).

### Перестановка соседних операций мастером на Android

Срез от принятого PR №27 `0926d0284c58bf94909ad476b142557cb927be9c`. В полном GET мастера к строке добавляется приоритет текущего утверждённого ПЗ. Краткий ответ оператора и ответы с фильтром сохраняются. Android показывает приоритет и действия на соседей той же группы, отправляет прежний PATCH с `X-Queue-Revision`, индексом, причиной и ключом повтора. После ответа или конфликта перечитывает серверный порядок. При потере квитанции доступен явный повтор той же команды; конфликт требует нового действия. Смена контекста скрывает данные и отменяет ожидающее отображение результата. [Контракт](22_C0_OPENAPI.yaml) · [№71](05_DECISION_LOG.md)

Код среза `bdd7f4aa42fbc47d663da82185d58250a27c502c`, [PR №28](https://github.com/LHONE-mf/Production-MF_V2/pull/28). Сквозной Android-тест на изолированном HTTPS/PostgreSQL с ограниченной ролью проверяет перестановку, границу приоритета, устаревшую ревизию, повтор без дублирования и отказы по роли и участку.

- **Пройдено.** PostgreSQL 25/25, сборка сервера и веба, проверка OpenAPI, deslop, [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47703058939), сервер и веб, изолированная установка, контроль артефактов, сборка Android и JVM в [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47703058948).
- **Не пройдено на начальном SHA.** Android instrumentation завершилась исключением Compose при закрытии Activity. Повтор выявил сбой при первом callback Wi-Fi в контрольном клиенте теста. Контрольный клиент теперь читает HTTPS-ответ напрямую через тот же `GET`. Результат повторной проверки ведётся в [PR №28](https://github.com/LHONE-mf/Production-MF_V2/pull/28).
- **Пропущено.** Ручной повтор матрицы v3, браузер и сборка релизного APK.
- **Физически недоступно.** Локальный эмулятор в Cloud. Эмулятор для проверки даёт GitHub Actions. Windows Test и физическая приёмка остаются открытыми.

Следующий шаг после зелёной сквозной проверки — адресное ревью привязки кнопок к ревизии, конфликтов и идемпотентного повтора. Кандидат остаётся на принятом SHA PR №27. Положительный подбор полуфабриката после подтверждённого выпуска и требуемого ОТК остаётся обязательным для Phase I.

Адресное ревью `c72d4bad` выявило P2: при потере Wi-Fi после записи сервером экран удалял исходный ключ вместе с сетевой попыткой. Теперь неизменяемая команда остаётся в памяти экрана той же сессии и участка, пока исход не подтверждён. Повтор доступен только после свежего чтения доступной очереди и явного нажатия. Отзыв доступа и смена сессии очищают команду. Старый сетевой ответ не применяет состояние новой попытки.

Инструментальный тест удерживает квитанцию уже принятой сервером команды на изолированном HTTPS, отключает и возвращает Wi-Fi, затем повторяет действие через экран. Проверяет исходные ключ, ревизию и тело, одну запись перестановки и аудита и отсутствие восстановления команды после отзыва и возврата закрепления. Штатная смена сотрудника проверяется тем же сценарием. Контракт REST сохранён. SHA и результаты обязательных проверок фиксируются в [PR №28](https://github.com/LHONE-mf/Production-MF_V2/pull/28).

## Текущий порядок и шаг 0 C2.1.6

Андрей разрешил начать C2.1.6 до положительной приёмки подбора. База — открытый [PR №17](https://github.com/LHONE-mf/Production-MF_V2/pull/17), `feat/c2-1-5-production-orders` на `a67898891683aef792ae0886c5e822ae136458bf`. На базе прошли [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47497835866), [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47497835845), PostgreSQL 17/17 и Firefox/REST с отказом по неподтверждённому полуфабрикату и последующим утверждением по сырью.

Выбран синтетический маршрут A8.4: сырьё → учебный замес → контроль результата на участке. Первый срез заканчивается подтверждением маршрута. Опубликованная карта в тесте задаёт две стадии и критерии. Начальник направляет ПЗ, технолог утверждает снимок, начальник подтверждает обе стадии и их зависимость через `PUT /api/v1/production-orders/{orderId}/route`. Сервер принимает полномочия и область организации из действующей сессии, связывает подтверждение с текущей утверждённой версией, сверяет стадии, структуру переданных зависимостей, организации участков и ограничения отзыва закреплённой карты. Пустой выбор полуфабрикатов обязателен для этого входа. Одно подтверждение на версию сохраняет автора и время, повтор возвращает уже записанный результат. Запись фиксирует план. Очереди, назначения людей и бригад, выдача, резерв, расход и выпуск находятся за границей среза.

Положительная приёмка C2.1.5 переносится на момент появления подтверждённого выпуска в C2.1.10 и положительного допуска, если ОТК обязателен. Тогда в другом ПЗ обязательны положительный подбор, выбор начальником, предложение маршрута и повторная проверка доступности при утверждении, включая отказ после потери пригодности. Источник количества — действующий складской учёт. [Правила C2.1.6–C2.1.11](../AGENTS.md#phase-i--c215c211-поручение-владельца-от-2026-12-05)

### Первый срез C2.1.6

Миграция 009 добавляет подтверждение, плановые операции и зависимости. Участок, версия, автор и обе стороны зависимости связаны в пределах организации. Прикладная роль читает и добавляет записи, история хранится по версиям. Сервер использует тот же транзакционный замок организации, что и утверждение, изменение ПЗ и отзыв карты. Сервер проверяет ацикличность переданных связей и наличие обязательных рёбер утверждённого снимка. Порядок строк не участвует в проверке графа. Отзыв блокирует свежее подтверждение. При некритическом отзыве записанное решение «продолжить» позволяет подтвердить план. При критическом отзыве требуется действующая версия. Квитанция повтора с исходным ключом подтверждает ранее сделанную запись. Запуск операции потребует отдельной актуальной проверки.

```text
До     REST → ПЗ → неизменяемые версии и решения, техкарты
После  REST → ПЗ → прежнее утверждение и контроль версии/отзыва
                → подтверждение → плановые операции и их зависимости
```

| Контракт | Проверка и результат |
| --- | --- |
| №82–83, A4.1, C0.3–C0.4 | HTTPS-путь от опубликованной карты и утверждения ПЗ до подтверждения двух стадий, зависимости и чтения квитанции. Серверная REST-регрессия проверила пропуск стадии, чужую зависимость, обратное ребро и непустой выбор. |
| №16–19, A6.3–A6.4, T12 | Неутверждённая и заменённая версии, а также ПЗ чужой организации отклонены. Проверены роль, организация, участок, CSRF, критический отзыв, отсутствие решения, пауза и обоснованное продолжение после некритического отзыва. |
| A5.2, C0.2, C0.8 | Параллельный повтор и повтор с тем же или новым ключом сохраняют одну запись, две стадии, одно ребро и одну аудиторскую запись. Конфликт UUID откатывает вставки. Снимок ПЗ, партии, физические остатки, движения и резервы сохранены. |
| A7–A8 | PostgreSQL 15, ограниченная роль, 18/18. Проверены чистая установка, повтор миграции и обновление с 008 с сохранением ранее принятого ПЗ, решения, запасов и оригиналов. C0 OpenAPI, DDL и трассировка, TypeScript, сборки сервера и веба, политика артефактов 9/9 и deslop-please 0.2.0 без подавлений прошли. |

После [независимого ревью](https://chatgpt.com/codex/tasks/6b145dd4-4d98-83eb-8049-bf9b9589d07d) записывающие запросы с проверкой действующей сессии явно используют `READ COMMITTED`. В тесте ограниченная роль подключается с дефолтом `REPEATABLE READ`. PostgreSQL подтверждает ожидание организационного замка до коммита правки версии или отзыва карты. В обоих случаях ожидающий запрос получает отказ по свежему состоянию без записи маршрута, аудита или ключа. Исходный ключ возвращает историческую квитанцию без побочных эффектов. Особое правило учебной карты удалено. REST-тест сохраняет две параллельные стадии с общим преемником, включая прежний код и названия стадий из фикстуры.

#### Канонические зависимости стадий

[Решение Андрея](05_DECISION_LOG.md#c216--обязательные-зависимости-стадий) определяет источник обязательных связей. Техкарта хранит явные пары стадий в неизменяемой версии требований. Снимок ПЗ по карте фиксирует связи выбранной версии. ПЗ без карты задаёт их до утверждения. При копировании переносятся связи из версии-источника. Отсутствие списка в старой версии сохраняет значение «неизвестно», а явный пустой список означает отсутствие обязательных связей.

Новый снимок с явными связями проходит обычное утверждение. Утверждённый старый снимок остаётся доступен в истории, новое подтверждение его маршрута отклоняется. Сервер проверяет узлы, циклы, дубликаты и наличие каждого обязательного прямого ребра. Дополнительные явно заданные связи проходят общую проверку графа. Ранее полученная квитанция возвращается по исходному ключу; следующая серверная команда выдачи обязана заново проверить текущую утверждённую версию и её явные связи.

Поле `requirements.stageDependencies` добавлено к требованиям техкарты, ПЗ и черновика. V3 уже подписывает весь канонический JSON плана. Старые события и их канонические байты сохраняются, новое поле подписывается только в новых ревизиях, где задано. Обновлённая схема читает оба варианта. Допустимая цель серверного отката для v3 проверена ниже. Выдача и очереди относятся к следующему срезу. [C0.3–C0.4](10_C0_TECHNICAL_DESIGN_DECISIONS.md#c03-логические-группы-данных-и-связи-производственного-маршрута--согласовано-2026-11-23) · [OpenAPI](22_C0_OPENAPI.yaml)

#### Совместимость и серверный откат v3

Синтетический стенд использовал три реально собранных сервера на одном PostgreSQL 15 с ограниченной прикладной ролью. Сохранены одна база, идентификатор окружения, эпоха синхронизации и ключи подписей и шифрования. Запросы выполнялись по HTTPS с проверкой синтетического сертификата. Клиентский стенд подписал события ECDSA через сериализаторы обеих версий и удерживал оригиналы в файловой очереди до подтверждения. Прогон проверяет протокол и файловую очередь стенда. Поведение Android на ошибке проверено по коду: HTTP 400 не меняет состояние outbox в `QueueDelivery`, а неподтверждённый архив не отмечается сохранённым в `PrivateBackup`. Проверка Room на эмуляторе описана отдельно ниже.

| Сценарий | Результат |
| --- | --- |
| Совместимый читатель до записи новых полей, `22f351928db1945e8e7afd9dfed40b2f657fdefd` | Старое подписанное событие v3 с отсутствующим списком принято и применено. Резервная копия получила `verified` и вернула точный оригинал. Снимок сохранил отсутствие поля. |
| Старый строгий сервер `3666db43c3b7f8e96b6d1c863123cc6b9f9fe3d6` и накопленная запись v3 с `[]` | Первичная доставка и загрузка резервной копии получили HTTP 400. Квитанции и архив отсутствовали, принятые серверные строки и байты всей локальной очереди на стенде совпали до и после отказа. Независимое событие старого клиента с отсутствующим полем и его архив в это же время приняты. |
| Сервер `94fe0cdd88187150c00935709e1a5afdbbedd685` и новая запись | Задержанное событие с `[]` применилось. Следующая подписанная ревизия с ребром также применилась, её квитанция намеренно не была обработана клиентом. Инкрементальная загрузка по прежнему курсору вернула три варианта отдельно: отсутствующий список, `[]` и список с ребром. |
| Строгий сервер после появления новых данных | GET прочитал новый снимок, уже выданную квитанцию и сохранённый архив с исходными байтами. Повторный POST того же подписанного оригинала получил 400. Одного успешного чтения для совместимости при откате недостаточно. |
| Возврат на `22f351928db1945e8e7afd9dfed40b2f657fdefd` с текущей базой | Повтор после пропущенной квитанции вернул исходную квитанцию. Задержанные новый и старый оригиналы получили подтверждение, очередь опустела. Шесть оригиналов и шесть применённых ревизий сохранены однократно. Складских движений и резервов нет. После `pg_dump` → `pg_restore` в отдельную базу совпали контрольные суммы шести оригиналов, шести квитанций, шести изменений и шести проверенных архивов. |

**Граница отката по A8.5.** Сначала проверяется совместимый сервер `22f3519` до допуска клиентов к записи нового поля. Этот SHA — проверенная серверная цель отката для signed v3 с сохранением текущей согласованной базы, окружения и ключей. Он предшествует изменениям клиентов, а его серверный код совпадает с `94fe0cd`. Если дефект общий для обоих серверов, возврат к `22f3519` его не устранит. В таком случае приём остаётся закрытым до совместимого исправления или проверенного восстановления с сохранением всех принятых записей. Строгий `3666db4` исключён как цель после допуска записывающих клиентов. Новые оригиналы могут находиться только в очередях устройств, даже при отсутствии соответствующих строк на сервере. Возврат базы и файлов к более ранней точке до открытия приёма допускается по A8.5 только при доказанном отсутствии новых принятых событий после неё. После открытия принятые оригиналы, квитанции и связи сохраняются.

Формат v3 и политика отката сохраняются. Старый v3 остаётся допустимым на совместимом сервере. Старый редактор не предоставляет ввод нового поля, а утверждение ПЗ с неизвестными связями требует явного списка. Офлайн-допуск и авторство сохраняются по A3.4/A3.12, повтор и квитанции — по A5.1–A5.3, снимок и оригиналы — по A5.14–A5.15 и A7.3–A7.5. [Журнал решений](05_DECISION_LOG.md) · [T08, T09, T17](25_C0_ACCEPTANCE_AND_DELIVERY.md) · [Протокол синхронизации](23_C0_EVENT_SYNC_PROTOCOL.md)

#### Очередь Room при смене сервера

На эмуляторе Android API 35 прошли обе фазы `signedV3QueueSurvivesServerRollback` на `a6d1d76ac420622471b3fc10ac9bc4920aa02aaf`. Сценарий использует действующие `DraftSync`, `WifiApi`, Android Keystore и зашифрованную Room. Обе версии сервера собраны из закреплённых SHA и запущены на одной изолированной базе PostgreSQL 15 с ограниченной прикладной ролью, одним адресом HTTPS, идентификатором окружения и ключами. Эмулятор проверяет TLS с временным тестовым CA. [Журнал Android CI](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47586310624/job/145882037354)

- Строгий `3666db4` вернул HTTP 400 на оригинал v3 с явным ребром. В Room сохранились исходные байты, подпись и авторство, статус — «Ожидает отправки» (`queued/pending`). В PostgreSQL отсутствовали оригинал, квитанция, изменение и архив.
- После `am force-stop` тест открыл Room в другом процессе и сверил статус, SHA-256 оригинала и подписи, автора, устройство и UUID. На `22f3519` штатная синхронизация перевела очередь в `received/applied`. Повтор исходного POST вернул ту же квитанцию. PostgreSQL подтвердил один оригинал с тем же SHA-256 и авторством, одну квитанцию, ревизию и архив. Android получил оригинальные байты из архива.
- Адресная проверка Room для T01 и T17 завершена. PR №18 готов к повторной приёмке в границах подтверждения маршрута и совместимости v3. Выдача участкам, физическая приёмка и обязательный положительный подбор полуфабриката остаются самостоятельными контрольными точками.

## Второй срез C2.1.6 — выдача начальной операции участку

База — проверенный `b52e94d4c788a983619a41741cc7a9a37941ed81` открытого [PR №18](https://github.com/LHONE-mf/Production-MF_V2/pull/18). Начальник выдаёт одну уже запланированную начальную операцию через `PUT /api/v1/production-orders/{orderId}/operations/{operationId}/issue` с `baseVersionId` и `Idempotency-Key`. Участок берётся из подтверждённого маршрута. Срез ограничен операцией без предшественников. Для последующих операций нужен отдельный контракт готовности по подтверждённым фактам.

| Контракт | Проверка |
| --- | --- |
| №16–19, №82–83, §4, §6–8, C0.3–C0.4 | Действующая сессия начальника, организация, подтверждённая операция, текущая утверждённая версия, явные зависимости и ограничения закреплённой карты проверяются в одной транзакции под существующим замком. В REST проверены чужая роль и организация, CSRF, отсутствие подтверждения, зависимая операция, замена версии, историческая квитанция подтверждения, критический отзыв, некритический отзыв до решения, пауза и обоснованное продолжение. Старый утверждённый снимок с историческим планом заблокирован. Новая утверждённая версия с явным `[]` допускается. |
| A4.1, A6.3–A6.4, C0.2 | Миграция 010 добавляет неизменяемый факт выдачи со ссылкой на операцию, автора и время. Параллельные запросы с разными ключами и повтор исходного ключа возвращают исходную квитанцию. Сохранены один факт и один аудит. При отказах нет записи выдачи, аудита или ключа. Планы, снимки, подписанные оригиналы, физические остатки, движения и резервы сохранены. |
| A7–A8 | PostgreSQL 15 с ограниченной ролью, 18/18. Чистая установка, повтор миграции и переход 009 → 010 сохраняют подтверждённый план. Отдельный HTTPS-прогон подтвердил отказ по старой версии, выдачу, повтор и нулевую складскую дельту. При восстановлении копии совпали выдачи, квитанции, аудит, склад и права. |

Следующий шаг — адресное ревью границы выдачи, включая общий транзакционный замок, неизменяемый факт и отказ при устаревшей версии или отзыве. Очереди, назначения людей и бригад, переназначение, старт и исполнение операции, склад и офлайн-выдача остаются за границей. Выдача участку не меняет разрешения на критический запуск. Положительный подбор полуфабриката и физическая приёмка остаются обязательными контрольными точками Phase I.

## Третий срез C2.1.6 — чтение очереди участка

База — проверенный `583d85fbd3eca4dcc5aee53c283289b8d51a2ec8` открытого [PR №19](https://github.com/LHONE-mf/Production-MF_V2/pull/19). Независимое ревью выдачи не выявило блокеров. [Ревью](https://chatgpt.com/codex/tasks/6b14b0d1-6d90-83eb-a848-0d4e58e6005f)

`GET /api/v1/operations?workshopId=…` принимает один участок и необязательный фильтр по ПЗ. Источник списка — факт выдачи из `operation_issues` и закреплённая операция из `operations`. В ответ входят идентификаторы операции, ПЗ, версии и участка, название стадии и статус `planned`. Список содержит текущую утверждённую версию. При замене версии прежняя выдача остаётся в истории. Отзыв карты не переписывает факт выдачи. Статус списка описывает плановую запись, без подтверждения допуска к запуску. Порядок по UUID служит стабильности ответа.

| Контракт | Проверка |
| --- | --- |
| §4, §7–8, №71, A4.4, C0.8–C0.9 | Начальник читает участок своей организации, мастер и оператор — закреплённый участок. Серверный запрос использует действующую сессию и актуальную привязку сотрудника. HTTPS-прогон проверил разрешённые роли, смену привязки в текущей сессии, отказ для ОТК и чужой организации, точный набор полей. |
| A4.1, A4.3, C0.3–C0.4 | Регрессия REST проверяет пустой список перед выдачей, одну выданную операцию, отсутствие стадии без факта выдачи, фильтр по ПЗ и исчезновение строки при замене версии с сохранением старой выдачи в БД. PostgreSQL с ограниченной прикладной ролью подтвердил неизменность выдач и склада после чтения. |

Один адресный независимый просмотр охватывает границу `GET /operations`: выборку действующих выдач, доступ к участку и минимальную проекцию оператора. Приоритеты, назначения и запуск остаются отдельными срезами. Положительный подбор выпущенного полуфабриката и физическая приёмка остаются контрольными точками Phase I.

### Веб-представление очереди в PR №20

Дополнение выполнено поверх проверенного и независимо просмотренного `22c7a5b4cc819b978a080675c4cfcad4d5d2d7fd`. Начальник открывает «ПЗ → Очередь участка». Селектор использует действующий `GET /workshops`, список — `GET /operations`, номер ПЗ — уже загруженное представление «ПЗ». Строка отмечена как выданная. Экран не разрешает запуск и не предоставляет действий над операцией. Веб-доступ мастера и оператора не утверждён действующим входом. Для браузерной проверки смены их личного закрепления требуется отдельное решение о веб-роли и доступе к ограниченному списку участков. [PR №20](https://github.com/LHONE-mf/Production-MF_V2/pull/20)

При переключении участка, обновлении или возврате к вкладке строки скрываются до актуального ответа. Текущий запрос отменяется при смене участка или уходе со страницы. Перед показом результата сверяется действующая сессия. Видимая вкладка также обновляется каждые 30 секунд. Без серверного уведомления об отзыве уже показанная строка может оставаться до следующей проверки.

Chromium на изолированном HTTPS/PostgreSQL с ограниченной ролью проверил выданную начальную операцию, пустой участок, отказ веб-входа оператора, задержанный ответ после переключения, отзыв сессии и вход в другую организацию. Браузер привязан к ключу локального Test-сертификата. TLS отдельно проверен доверенным Test-сертификатом. Firefox остановился при запуске профиля. Известные открытые вопросы — отдельная регрессия видимости уже выданной операции после отзыва техкарты и измерение длинной очереди.

### Android-обзор оператора в PR №20

База веб-среза — `6fc263bae311903231265d3e80e226e745697af3`. Оператор открывает «Очередь участка» на главном экране после штатного личного входа. Экран берёт закрепления из свежего `GET /me` и запрашивает краткий список через `GET /operations?workshopId=…`. Строки содержат стадию, идентификатор ПЗ и отметку «Выдано». У экрана нет действий запуска и локального хранилища строк. [A4.4](05_DECISION_LOG.md) · [PR №20](https://github.com/LHONE-mf/Production-MF_V2/pull/20)

Переключение участка, обновление, уход с экрана и смена доступной сети сбрасывают прежний ответ. При смене сотрудника экран закрывается через штатную сессию. Серверные полномочия повторно проверяются при запросе; открытый экран обновляется каждые 15 секунд. Отдельные Android-инструментальные проверки покрывают согласованную выдачу, пустой участок, запрет чужого участка, потерю Wi-Fi, смену сотрудника и обновление представления после задержанного ответа. Они используют штатный эмуляторный CI, временный CA и отдельные синтетические записи в Test. Ранее принятая веб-граница и неблокирующие вопросы сохраняются.

## Четвёртый срез C2.1.6 — первичное назначение одного оператора

База — `a5fa1d13005e05bc2aaa6bfe3c1370a0c12da625` открытого [PR №20](https://github.com/LHONE-mf/Production-MF_V2/pull/20). `POST /api/v1/operations/{operationId}/assignment` принимает UUID оператора, причину и ключ идемпотентности. Начальник назначает в своей организации, мастер — в закреплённом участке. Исполнитель — действующий оператор этого участка. Срез касается уже выданной начальной операции текущей утверждённой версии ПЗ.

| Контракт | Проверка |
| --- | --- |
| §4 и §8 правил №1–83, A2.1–A2.2, A4.4, C0.8–C0.9 | REST подтвердил работу начальника и мастера, отказ чужой организации и незакреплённого мастера, отказ для неподходящей роли, заблокированного и чужого оператора. После потери участка прежний ключ мастера также отклоняется. |
| A4.1, A6.3–A6.4, C0.2, C0.4 | Общая транзакция проверяет выдачу, состояние версии и ограничения техкарты. Совпадающие запросы возвращают один сохранённый факт, попытка изменить назначение отклоняется. Запись, аудит и квитанция атомарны. Миграция 011 даёт прикладной роли чтение и вставку назначений. |
| A7–A8 | PostgreSQL 20/20 с ограниченной ролью. Проверены HTTPS REST, переход 010 → 011 и повтор миграции, восстановление назначений, квитанций, аудита и прав. Планы, выдача и складской учёт при назначении не меняются. |

Следующий шаг — адресное ревью транзакционной границы первичного назначения, проверки участка и исторического повтора. Назначения бригад, переназначение, показ личных назначений, зависимые операции и запуск остаются отдельными срезами. Положительный подбор подтверждённо выпущенного полуфабриката и физическая приёмка остаются контрольными точками Phase I.

### A4.4 — личная отметка на Android

Срез продолжает [PR №21](https://github.com/LHONE-mf/Production-MF_V2/pull/21) от проверенного `efe60bf1105895bf508982d85fab722dcb5688c2`. Краткий общий список участка сохраняет прежний ответ. `GET /operations/my-assignments?workshopId=…` возвращает только UUID операций лично назначенного оператора, определённого по действующей сессии. Сервер сверяет закреплённый участок, факт выдачи и текущую утверждённую версию. Автор назначения, причина и данные других исполнителей в этот ответ не входят. [A4.4](05_DECISION_LOG.md) · [Контракт](22_C0_OPENAPI.yaml)

Android помечает совпавшую со своим назначением строку «Назначено вам». Существующее пояснение о выдаче сохраняется. Экран держит личные метки только в памяти, в пределах текущего ответа и сессии. При уходе с экрана, смене участка, сети или оператора прежние результаты сбрасываются. Внешнюю смену закрепления открытый экран обнаруживает при следующем чтении. Серверная регрессия и два Android-сценария проверяют одинаковую общую строку у двух операторов, личную отметку лишь у назначенного, отказ после потери закрепления и доставку задержанного результата после смены тестовой сессии.

### Первичное назначение из веб-очереди начальника

Дополнение в [PR №21](https://github.com/LHONE-mf/Production-MF_V2/pull/21) от `f3c25921230733e9e03ee74a5d8abfaf0dbd3ff6`. В «ПЗ → Очередь участка» начальник открывает первичное назначение из строки выданной операции. Форма использует штатный справочник сотрудников, показывает действующих операторов выбранного участка и передаёт оператора и причину в прежний `POST /operations/{operationId}/assignment`. Сервер проверяет выдачу, версию, полномочия и отсутствие прежнего назначения. Общая очередь по-прежнему не сообщает о наличии исполнителя. Если первое назначение уже записано, форма показывает ответ сервера.

При смене участка форма закрывается, её запросы отменяются. Подтверждение недоступно во время перепроверки очереди. Запрос привязан к выбранной операции и CSRF действующей сессии. После ответа клиент проверяет текущую сессию перед показом квитанции. Повтор неизменной формы сохраняет ключ запроса.

Chromium на изолированном HTTPS/PostgreSQL с ограниченной ролью подтвердил отказ после потери закрепления выбранного оператора, успешное назначение действующего оператора и отсутствие запоздалой формы при смене участка. В БД одна запись назначения, один аудит, складская дельта отсутствует. Браузер использовал пин ключа Test-сертификата, отдельная проверка TLS прошла по доверенному сертификату.

## C2.1.6 — порядок серверной очереди по приоритету ПЗ

Срез от проверенного `5cb00087fd19c54027da18e2b94818933b2dd404` в [PR №21](https://github.com/LHONE-mf/Production-MF_V2/pull/21). По §7 и №71 `GET /operations` сортирует выданные операции по приоритету текущего утверждённого снимка ПЗ. Высокий идёт перед обычным, обычный перед низким. Для исторического снимка с отсутствующим полем действует существующее значение по умолчанию «обычный». При равенстве действует прежний порядок по UUID операции. Состав полей, полномочия и порядок личных идентификаторов назначения сохраняются. [№71](01_BUSINESS_LOGIC_APPROVED_1-83.md) · [Контракт REST](22_C0_OPENAPI.yaml)

Адресная REST-регрессия проверяет четыре выданные операции, включая равенство обычного и отсутствующего приоритета, исключение стадий без выдачи, видимость начальнику и оператору своего участка и отказ по чужому участку.

## C2.1.6 — ручная перестановка двух операций одного приоритета

Срез в [PR №22](https://github.com/LHONE-mf/Production-MF_V2/pull/22) от `431e2876318a87260d6fcce54aea31eac0db77eb`. Начальник организации и мастер закреплённого участка получают `X-Queue-Revision` вместе с полной очередью. Команда `PATCH /operations/{operationId}/queue` с этой ревизией, причиной и позицией соседней операции атомарно меняет местами две выданные операции одного приоритета. Позиция считается с нуля. Сервер проверяет актуальное закрепление, утверждённые версии обоих ПЗ и действующие ограничения техкарт. Оператор видит обновлённый порядок в прежнем кратком представлении. [Контракт REST](22_C0_OPENAPI.yaml)

Факт перестановки, аудит и квитанция фиксируются одной транзакцией. Прежняя ревизия даёт конфликт, повтор исходной команды в пределах действующего доступа возвращает квитанцию. Маршрут, снимки ПЗ, выдача, назначения и склад сохраняются. REST-регрессия проверяет перестановку, потерю закрепления, конкуренцию двух ключей, смену утверждённой версии и инварианты на ограниченной роли PostgreSQL.

Следующий контроль — адресное ревью порядка, области доступа и конкурентных запросов. Уточнение Андрея от 6 декабря сохраняет перестановку только внутри одного приоритета. Измерение на длинной очереди и клиентские действия выходят за границы среза.

## C2.1.6 — замена индивидуального исполнителя до запуска

Основа — проверенный [PR №22](https://github.com/LHONE-mf/Production-MF_V2/pull/22) на `9a4cdb785e28410e843715ce78dd58df77d298d3`. По §4, §8 и №75 начальник организации и мастер закреплённого участка могут заменить оператора выданной начальной операции другим действующим оператором того же участка. Прежнее назначение, его причина, автор и время сохраняются. Для команды замены достаточно нового исполнителя и ревизии текущего назначения. Комментарий предыдущего оператора добровольный, акт передачи не требуется. [Правила №1–83](01_BUSINESS_LOGIC_APPROVED_1-83.md) · [Контракт REST](22_C0_OPENAPI.yaml)

Миграция 013 хранит ревизии в журнале назначений. Личная отметка Android использует существующий REST-вход и показывает только исполнителя последней ревизии. Общая очередь участка сохраняет прежние поля. Команда проверяет действующую сессию, закрепление, текущую утверждённую версию ПЗ и ограничения техкарты. Ревизия, аудит и квитанция пишутся атомарно. Запоздалая команда получает конфликт, повтор подтверждённого запроса в действующей области доступа возвращает историческую квитанцию. Снимок, выдача и склад сохраняются.

В текущем стеке сервер умеет выдавать плановые операции. Когда появится запуск, он и переназначение должны в общей транзакционной границе проверять состояние исполнения и актуального исполнителя. Положительный подбор выпущенного полуфабриката остаётся обязательным для Phase I.

### Замена исполнителя через веб начальника

База — принятый PR №28 `e9765cbc5f396bbe5bb1d40a7a274bf71fd7d06a`. Начальник открывает назначение из очереди. Форма читает защищённый GET назначения, а замена передаёт действующему PATCH исходную ревизию и ключ повтора. Общая очередь сохраняет прежние поля. Для бригад форма показывает статус назначения без команды замены. При конфликте начальник закрывает и открывает форму для чтения свежей ревизии. [Контракт](22_C0_OPENAPI.yaml) · [PR №29 и CI](https://github.com/LHONE-mf/Production-MF_V2/pull/29), код `da2d7d41fce3c8300a19d46e5062ebcd910e4461`

- **Пройдено.** Chromium на синтетическом HTTPS с доверенным сертификатом и PostgreSQL с ограниченной прикладной ролью. Первичное назначение, замена, отказ устаревшей ревизии и чужой организации, повтор после потери квитанции с тем же ключом и телом. Сохранены автор и причина исходного назначения. В дополнительном прогоне запоздалая квитанция не сменила выбранный участок. Для двух операций в сумме пять ревизий и три записи аудита замены, без складской дельты. Typecheck, build, deslop и `git diff --check` прошли.
- **Не пройдено в первом локальном запуске.** Селектор теста не нашёл поле браузера. Повтор с селектором по роли прошёл.
- **Пропущено.** Ручные Android и v3, сборка релизного APK. Контракт REST сохранён.
- **Физически недоступно.** Приёмка Windows и M1–M8/L1–L4 остаётся открытой.

Следующий шаг — адресное ревью области доступа к назначению, привязки формы к сессии и операции и повтора исходной ревизии. Кандидат остаётся на принятом PR №28. Положительный подбор полуфабриката после выпуска и требуемого ОТК остаётся обязательным.

### Репетиция восстановления 013 по A8.5

Матрица проверена на синтетическом PostgreSQL 15 с ограниченной прикладной ролью и обычным HTTPS с проверкой сертификата и имени. Серверные процессы запускались последовательно. Каждую копию восстановили в отдельную базу и проверили её штатным мигратором.

| Граница | Проверенная цель и результат |
| --- | --- |
| До возобновления приёма | Сервер 012 `9a4cdb785e28410e843715ce78dd58df77d298d3` на копии 012, снятой после остановки приёма. Мигратор, очередь, единственная личная отметка и повтор первичного назначения прошли. Мигратор 012 отказался принимать базу 013. Возврат с копией 012 допустим только при доказанном отсутствии принятых с её момента записей и при наличии согласованной копии обязательных файлов. |
| После приёма замены | Восстановительная сборка из `2529ba867f2f524c790c7295db173e2e7aed5716` на копии 013, снятой после принятия и повтора замены. Сборка сохраняет миграции и весь журнал ревизий. В исходнике сборки исключена только регистрация PATCH переназначения, что даёт HTTP 404. Прежняя очередь, личная отметка и повтор первичного POST прошли. Контрольная сумма изменённого `operation-assignments.ts`: `cf5d73de6df2c14003e1ac34a73d5d1da2d1275b7e224a151efc4574ff676917`. |
| Возврат к полной 013 | Полный `2529ba867f2f524c790c7295db173e2e7aed5716` запущен на восстановленной 013. Повтор PATCH вернул прежнее тело квитанции побайтно. Сохранились две ревизии, один текущий исполнитель, одна квитанция и один аудит замены. Сверены контрольные суммы всех исходных событий, назначений, квитанций, аудита, снимков, выдач и складских движений. REST подтвердил отказ чужой организации и участка. База Test отказалась открыться сервером с конфигурацией Production. |

[Сценарий репетиции](../.github/checks/c216-assignment-recovery.sh) собирает три изолированных экземпляра из закреплённых Git SHA с установленными зависимостями из `package-lock.json`. Для запуска из корня репозитория задаются `APP_ENV=test`, `APP_DB_ROLE`, `DATABASE_URL` и `MIGRATION_DATABASE_URL` для одноразового PostgreSQL на loopback. Команда — `bash .github/checks/c216-assignment-recovery.sh <контейнер>`. Сценарий создаёт отдельные синтетические базы, поднимает HTTPS только на loopback и удаляет временные файлы после проверки.

После открытия приёма источник восстановления обязан включать все принятые записи вплоть до новой остановки. Репетиция покрыла базу и REST этого среза. Согласованную копию внешних обязательных файлов, окна обслуживания и полномочия реального Test проверяют отдельно. Сервер 012 на схеме 013 не является целью восстановления: мигратор отклоняет 013, прежний ключ назначения изменён, а прежнее чтение считает историческое назначение текущим.

## C2.1.6 — первичное назначение бригады

Срез от проверенного [PR №23](https://github.com/LHONE-mf/Production-MF_V2/pull/23) на `0548b46e470511bcd0a6897ddcb40077bad298d8`. По §4, §8 и C0.4 начальник организации или мастер закреплённого участка может первично назначить состав бригады на выданную начальную операцию текущего утверждённого ПЗ. В `POST /operations/{operationId}/assignment` указываются разные действующие операторы участка и, при необходимости, ответственный из этого состава. Состав хранится в той же ревизии журнала назначений. Ответственный сохраняет полномочия оператора, авторство назначения фиксируется отдельно. Индивидуальный POST и его исторические квитанции совместимы с прежними клиентами. [Бизнес-правила](01_BUSINESS_LOGIC_APPROVED_1-83.md) · [Контракт REST](22_C0_OPENAPI.yaml)

Личный список по A4.4 показывает идентификатор операции каждому действующему участнику в пределах его закрепления. Краткая очередь сохраняет прежние поля. Новое назначение на уже занятую операцию с иным составом, ответственным или типом получает конфликт. Повтор исходного ключа сохраняет единственную запись и аудит независимо от порядка перечисления участников. Снимок ПЗ, выдача и склад сохраняются. Переназначение индивидуального исполнителя продолжает работать в индивидуальном назначении.

PostgreSQL 15 с ограниченной ролью — 25/25. В регрессии оба участника видят личную отметку, сторонний оператор участка видит только общую очередь. Проверены недействующий и чужой участники, исключение дополнительных полномочий ответственного, конфликт и повтор. При переходе 013 → 014 сохранены существующее индивидуальное назначение и оригиналы. В отдельном HTTPS-прогоне принято назначение без ответственного, затем копия снята после остановки сервера и восстановлена в отдельную базу. Сервер 014 прошёл штатную миграцию восстановленной базы и вернул те же личные отметки и побайтную квитанцию. Совпали контрольные суммы журнала, текущего состава, аудита, оригиналов, квитанций и складских движений.

По A8.5 до открытия приёма и при доказанном отсутствии новых записей доступен возврат к согласованной копии 013 с её сервером. После приёма назначения бригады проверенная цель синтетической репетиции — полный сервер 014 с копией, содержащей все принятые записи. Сервер 013 и прежняя восстановительная сборка 013 несовместимы со схемой и видимостью бригад. Проверка внешних файлов и целевой среды требуется перед реальным переходом. Физическая приёмка и положительный подбор выпущенного полуфабриката остаются открытыми.

## C2.1.6 — замена одного участника бригады

Срез в [PR №24](https://github.com/LHONE-mf/Production-MF_V2/pull/24) от `d908e9c035fb950a6a27e1d022d1c4f08ae978b0`. По §4 и §8 начальник или мастер закреплённого участка может заменить одного участника бригады до начала исполнения выданной начальной операции. `PATCH /operations/{operationId}/assignment` принимает новую версию состава и базовую ревизию. Сервер проверяет текущий ПЗ и ограничения техкарты, действующий доступ и закрепление всех участников нового состава. Численность сохраняется. Действующий ответственный остаётся участником с ролью оператора; бригада без ответственного сохраняет этот режим. [Бизнес-правила](01_BUSINESS_LOGIC_APPROVED_1-83.md) · [Контракт REST](22_C0_OPENAPI.yaml)

Ограничение 014 требовало `revision = 1` для бригады. Миграция 015 снимает только это условие. Состав остаётся в существующем журнале назначений, предыдущая запись сохранена. Новая ревизия, аудит с персональным автором и квитанция атомарны. Два запроса с одной базовой ревизией дают одну новую запись и один конфликт. Исторический повтор требует действующего доступа и возвращает прежнюю квитанцию. Личная отметка по A4.4 появляется у нового участника и исчезает у выбывшего. Общая очередь, снимок ПЗ, факт выдачи и складские записи сохранены.

PostgreSQL с ограниченной ролью — 25/25. Проверены основная замена, отказ при попытке убрать ответственного, изменить численность или назначить чужого участника, потеря закрепления и сессии мастера, конкуренция и повтор. В адресном HTTPS-прогоне существующий состав и первичная квитанция прошли 014 → 015; после принятой замены сохранены обе ревизии, проекция, аудит, оригиналы и обе квитанции. Копия восстановлена в отдельную базу полным сервером 015; квитанции совпали побайтно. Мигратор 014 отклонил базу 015.

Граница A8.5: после принятой замены проверенная синтетическая цель восстановления — полный сервер 015 с копией, содержащей все принятые записи. Адресное ревью проверяет единственность текущей ревизии, полномочия и сохранение ответственного. Когда появится запуск, он должен сериализоваться со сменой состава, чтобы проверять актуальную ревизию назначения. Физическая приёмка и положительный подбор выпущенного полуфабриката остаются открытыми.

### Замена участника бригады через веб начальника

Код `7d475265e14b123481dcde075388d723404b7b22`, база принятый PR №29. Форма читает состав, ответственного и ревизию отдельным GET. Начальник выбирает одного заменяемого участника и действующего оператора участка вне состава. Ответственный остаётся участником с прежними полномочиями. PATCH получает полный состав прежней численности и исходную ревизию. Повтор использует прежний ключ и тело, конфликт требует заново открыть форму. [Стек PR и CI](https://github.com/LHONE-mf/Production-MF_V2/compare/feat/c2-1-6-web-reassignment...feat/c2-1-6-web-crew-replacement)

- **Пройдено.** Chromium на изолированном HTTPS/PostgreSQL с ограниченной ролью: первичная бригада, замена, сохранение ответственного, конфликт старой ревизии, повтор после потери квитанции, отсутствие личных полей в очереди, первичное индивидуальное назначение и замена. PostgreSQL подтвердил три ревизии бригады, две индивидуальные ревизии, по одной записи аудита на принятую замену и нулевую складскую дельту. Typecheck, build, deslop и `git diff --check` прошли.
- **Не пройдено.** Локальных сбоев в адресной проверке нет. Результат C1 фиксируется в PR.
- **Пропущено.** C0, поскольку REST-контракт сохранён. Ручной Android/v3 и релизный APK вне прогона.
- **Физически недоступно.** Приёмка M1–M8/L1–L4 остаётся открытой.

Следом адресное ревью формы замены, неизменности ответственного и повтора. Выдача зависимых операций и запуск остаются открытыми. Положительный подбор после подтверждённого выпуска и требуемого ОТК остаётся обязательным для Phase I.

## C2.1.6 — первичное назначение бригады в веб-очереди начальника

Срез в [PR №24](https://github.com/LHONE-mf/Production-MF_V2/pull/24) от проверенного `3e191cdb40fab1b22fbe996504ef8414d6520f60`. В «ПЗ → Очередь участка» действующая форма начальника позволяет выбрать одного оператора либо бригаду. Состав выбирается из действующих операторов участка по штатному справочнику. Ответственного можно выбрать из отмеченных участников; снятие отметки сбрасывает его выбор. Первичное назначение подтверждает прежний `POST /operations/{operationId}/assignment`. Сервер проверяет полномочия, актуальную выдачу, версию ПЗ и пригодность участников. Общая очередь сохраняет прежние поля. [Бизнес-правила §4 и §8](01_BUSINESS_LOGIC_APPROVED_1-83.md) · [Контракт REST](22_C0_OPENAPI.yaml)

Форма привязана к сессии, участку и операции. Проверка сессии выполняется до отправки и перед показом квитанции. При уходе из контекста запросы формы отменяются, запоздалый ответ не возобновляет отправку и не показывается в новой сессии. Chromium на изолированном HTTPS с доверенным сертификатом и PostgreSQL с ограниченной ролью подтвердил доступность индивидуального режима, выбор бригады и ответственного, отказ `403` после потери закрепления и успешный повтор после его восстановления. При задержанной проверке сессии выход и вход в другую организацию закрыли форму без отправки назначения. В базе одна ревизия бригады, одна запись аудита и нулевая складская дельта.

## История входной приёмки C2.1.5

Аудит от 2026-12-05. Исходный head — `bbbe2c8e7683a4a7447d2a09035d4d1e314479d7`, база — `55e7e5c18249ae194497570402795538d1924ad0`. Проверенная версия приложения — `eb6382050957366286d78673a82bc16755954088`. На этой версии PR технически сливаем. Предметная приёмка C2.1.5 остаётся открытой. [PR №17](https://github.com/LHONE-mf/Production-MF_V2/pull/17).

## Findings

| Приоритет | Требование и результат |
| --- | --- |
| P1, открыто | №82–83, §7 и C2.1.5.3 требуют подбора подходящих существующих полуфабрикатов, выбора начальником и предлагаемого маршрута. Строка .5 в плане поставки включает выбор. При этом OpenAPI помечает отдельные методы предложения маршрута как `C2.1.6-or-later`, а реализация .5 блокирует утверждение при зависимости от полуфабрикатов. Срок двух методов сам по себе не закрывает критерий выбора в .5. Нужна подтверждённая проекция происхождения, качества, доступности и совместимости грейдов, либо решение владельца о раздельной приёмке с указанием среза положительного сценария. Блокировку сохранять. |
| P1, исправлено | №70, 82–83 и C2.1.5.3. При создании из копии сервер удалял выбор, явно сделанный для нового ПЗ. Это позволяло плану пройти проверку без учёта указанной зависимости. REST-регрессия воспроизвела потерю выбора на исходном коде и подтвердила сохранение новой зависимости, отказ обычного и форсированного утверждения и отсутствие переноса выбора исходного ПЗ. |
| P1, исправлено | A6.3, T12 и C2.1.5.2. Обновление списка веб-ПЗ во время правки подменяло базу сохранённого снимка актуальной версией. Firefox воспроизвёл HTTP 200 вместо 409. Теперь правка и подтверждаемое решение привязаны к версии, показанной при открытии формы. Повторный запуск подтвердил 409 с сохранённым предложением. |
| P2, исправлено | C2.1.5.2. При втором возврате веб и Android читали первое замечание. Оба клиента используют последнее решение о возврате из упорядоченной истории. Браузерный сценарий провёл два возврата, с исправлением и повторным направлением после каждого. Android собран и прошёл существующую инструментацию. Отдельная визуальная проверка двух возвратов на Android не проводилась. |

Источники требований [№1–83](01_BUSINESS_LOGIC_APPROVED_1-83.md), [A1–A8 и C2.1.5.1–3](05_DECISION_LOG.md), [C0.1–C0.10](10_C0_TECHNICAL_DESIGN_DECISIONS.md), [E1–E16](33_ENGINEERING_MODULE_APPROVED_E1-E16.md), [план поставки](25_C0_ACCEPTANCE_AND_DELIVERY.md), [OpenAPI](22_C0_OPENAPI.yaml) и [граница .5](37_C2_1_5_PRODUCTION_ORDERS.md).

## Проверки

| Проверка | Статус и доказательство |
| --- | --- |
| Сервер и PostgreSQL 15 | Пройдено, 17/17 на исходной и исправленной версиях. Новая REST-регрессия падала на исходной реализации. Изолированные базы и ограниченная прикладная роль. Чистая установка, повтор миграции и обновление 001–006 → 007 → 008 с данными, права и организации, существующие сценарии ОТК, подписи v1/v3, поздняя доставка, конфликты, повтор запроса, отзыв, гонки решений и атомарная публикация SKU. |
| C0 и сборка | Пройдено. OpenAPI 3.1, 82 операции, 6 примеров, 17 проверок событий и квитанций, 83 строки трассировки. DDL и ограничения C0 применены в отдельной базе. Typecheck, сборка сервера и веб, политика хранения артефактов 9/9. |
| Архитектура | Пройдено. deslop-please 0.2.0, TypeScript и Python без подавлений. Python-скрипты проверены временной копией с минимальным `pyproject.toml` для обнаружения. Kotlin проверен сборкой и тестами проекта. |
| Восстановление | Пройдено. `pg_dump -Fc` → `pg_restore --exit-on-error` в отдельную базу. Совпали контрольные суммы записей 7 ПЗ, 10 версий, 11 решений, 51 оригинала, 4 проверенных архивов, 12 ограничений качества и байты файла ОТК. Также прошла независимая установка и репетиция восстановления в CI. |
| Firefox | Пройдено на 390 px с доверенным синтетическим CA и проверкой имени. Вход двух ролей и перезагрузка веб-сессии, неполное сохранение, копирование и направление, конкурирующая версия, два возврата, повторное направление и утверждение. Регрессия в `.github/checks/c215-browser.py` использует собранный HTTPS-сервер и данные свежего серверного прогона. |
| Android | Пройдено в Actions. Сборка приложения и тестового APK, `testDebugUnitTest`, 8 инструментальных тестов на API 35. Действующие сценарии покрывают смену пользователя с офлайн-очередью, перезапуск, отзыв и доставку подписанного плана v3. Загрузка APK пропущена. |
| Подбор полуфабрикатов | Не пройдено. Защитный отказ проверен. Положительный выбор и предложенный маршрут из подтверждённых производственных данных отсутствуют. |
| Windows Test и M1–M8/L1–L4 | Физически недоступно в Cloud. Приёмка остаётся открытой. |

CI проверенной версии [контракты C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47492028622), [сервер, Android и установка](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47492028605) и [журнал Android](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47492028605/job/145586709016).

## Архитектурные границы и переход к .6

Сервер ПЗ владеет переходами и атомарным утверждением, документы владеют схемой плана и версиями карт, каталог публикует номенклатуру в транзакции ПЗ. Sync владеет приватным потоком, квитанциями и оригиналами. Запись черновика не публикует SKU и не расходует материалы. В .5 нет назначений на участки. Доступ к ПЗ ограничен начальником и технологом своей организации, а область участка действующих складских и ОТК-операций проверяется отдельно.

`FoundationModel` в `MainActivity.kt` по-прежнему связывает сессию, экраны и запуск синхронизации, как отмечено в MF-03. Доступ к экрану проверяется через существующий контур сессии, а JSON плана и экран ПЗ вынесены в отдельные файлы. В веб-компоненте версия привязана к форме, а проверка актуальности и история остаются на сервере. Перед .6 следует удержать границу между утверждённым снимком ПЗ, доступом участка и исполнением. [Архитектурный аудит](ARCHITECTURE_AUDIT.md).

Порядок запуска .6 уточнён владельцем в начале этого документа. Порядок .6–.11 и границы прежних разрешений закреплены в [правилах Phase I](../AGENTS.md). Проверенные срезы интегрируются в отдельную ветку кандидата.

## Продолжение. Подбор в C2.1.5

Андрей выбрал «Сначала закрыть подбор в C2.1.5». Отправная точка — `434feb1bd572a04e603cd48aa1a7e530f81440cb`, CI этой ревизии прошёл. Настоящий срез фиксирует проверку источников и защитную REST-регрессию. [Решение владельца](05_DECISION_LOG.md#c215--производственные-задания) · [исходный CI](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/47493005562) · [проверки текущего PR](https://github.com/LHONE-mf/Production-MF_V2/pull/17/checks).

| Требуемый факт | Что подтверждает текущий сервер |
| --- | --- |
| Доступное количество по организации и месту, №81–82 | Склад вычисляет доступность позиции из физического количества, резервов и ограничений. Миграция 005 и `applyInbound` проводят входящие события по сырью и материалам. Опубликованная номенклатура `intermediate` фиксирует тип результата, а утверждённый снимок ПЗ фиксирует плановое количество. Выпуск из них не следует. |
| Подтверждённое производственное происхождение, №58, 80–82 | В применяемых миграциях 001–008 нет записи выпуска полуфабриката и связей с исходными партиями, операцией и событием. Проектная `lot_genealogy` из DDL C0 связывает эти сущности, но не является применённой миграцией или источником фактов. |
| Годность, ограничения и грейды, №58–60, 82 | `active_quality_holds` и решения C2.1.3 относятся к входящим партиям. Текущая схема упаковок не хранит грейд выпуска. Версии требований техкарт и ПЗ хранят критерии плана, но не содержат структурированных разрешённых пар, с которыми можно сверить конкретные партии. Для электродов без грейдов также действуют ограничения карты. |
| Подтверждаемый маршрут, №83 и C2.1.5.3 | Существующий план содержит упорядоченные стадии, потребности и выбор позиций. В нём нет связи между нужным количеством полуфабриката и стадиями его изготовления. Удаление стадий по имени или по виду номенклатуры может исключить обязательную проверку. Два метода предложения и метод подтверждения описаны в OpenAPI с прежней меткой `C2.1.6-or-later` и ещё не зарегистрированы сервером. Решение владельца сохраняет критерий выбора в .5. |

Источники [№1–83, §7, §15 и §16](01_BUSINESS_LOGIC_APPROVED_1-83.md), [проектный DDL C0](21_C0_POSTGRES_SCHEMA.sql), [OpenAPI](22_C0_OPENAPI.yaml), [входящие остатки](../server/migrations/005_inventory_inbound.sql), [входной контроль](../server/migrations/007_incoming_quality.sql), [план ПЗ](../server/src/documents/order-planning.ts), [техкарты](../server/src/documents/tech-cards.ts).

**Блокер.** Без канонического производителя фактов о выпуске, происхождении и производственном качестве сервер не может предъявить хотя бы одну подтверждённую подходящую позицию. Без версионного правила применимости и связи потребности со стадиями сервер также не может безопасно вычислить предложение маршрута. Для продолжения достаточно одного из следующих решений по источнику.

1. Указать существующий утверждённый источник всех этих фактов и правил, если он есть. Подключить узкий читающий интерфейс к нему и к действующему складскому расчёту. Проверки перед утверждением должны использовать согласованный актуальный снимок в той же серверной транзакции.
2. Согласовать в C2.1.5 реализацию недостающих канонических записей из проектных контрактов C0. Нужен минимальный подтверждённый факт выпуска с генеалогией и качеством в существующем учёте, а также связь версионированной совместимости и стадий с потребностью в версии требований. Эта зависимость затрагивает архитектуру выпуска и проверки качества. Согласование должно определить владельца записи, событие и применимость, прежде чем появятся эндпоинты подбора. Назначения, очереди, выдача, резервирование и выполнение остаются в своих срезах.

Веб и Android проверены по затронутому пути: редакторы показывают ограничение подбора и используют действующие REST-команды. Контракт и интерфейсы в этом срезе не менялись. Новая REST-регрессия берёт доступную позицию из действующего `GET /inventory` на синтетических данных. Чужая организация получает 404. Одновременное обычное и форсированное утверждение получают 409, снимок и история ПЗ, движения и резервы сохраняются. Положительный тест подбора и гонка со сменой производственного статуса физически недоступны в текущей модели. Сценарий с изменением статуса должен войти в приёмку после появления канонического источника. Windows Test и M1–M8/L1–L4 остаются открытыми.

Локально пройдены 17/17 серверных тестов на новых базах PostgreSQL 15 с ограниченной ролью, включая чистую установку и обновление с данными. Актуальные OpenAPI, трассировка C0 и deslop-please 0.2.0 для TypeScript прошли. Python и клиентский код в этом срезе не менялись. Отдельные повторные браузерные и Android-прогоны локально пропущены, результаты предыдущего среза указаны выше. Текущий CI запускается при обновлении PR.

## Канонический выпуск и источник подтверждения

Отправная точка — `32b663d48c6b5757c3e0e066b73d9c8e0b62164e`. Владелец согласовал фиксировать при подтверждении закрытия операции выпуск на изготовившем участке, исходные партии и статус качества в рамках единого учёта. Совместимость грейдов и необходимые стадии определяет версия техкарты или ПЗ. [Журнал решений](05_DECISION_LOG.md#c215--производственные-задания).

**Статус среза.** Защитная граница подтверждена. Миграция выпуска и положительный сценарий заблокированы отсутствием применённого факта закрытия с подтверждёнными производственными записями.

- §8, №28 и №76 требуют закрытия мастером своего участка либо начальником с проверкой обязательных полей. №81 помещает выпуск на изготовивший участок. Закрытие, передача и заключение о пригодности фиксируются раздельно. [Бизнес-логика](01_BUSINESS_LOGIC_APPROVED_1-83.md).
- В C0 `OperationClosed` несёт идентификатор операции и ссылку на версию. Выпуск и ссылки на фактический расход относятся к `OperationResult` и подтверждённым движениями расхода. `operations`, движение `output` и генеалогия описаны в проектной схеме. Миграции 001–008 их не создают. Текущий обработчик применяет только события черновика и входящего прихода. [OpenAPI](22_C0_OPENAPI.yaml) · [DDL C0](21_C0_POSTGRES_SCHEMA.sql) · [схема событий сервера](../server/src/sync/sync-event.ts).
- Роль мастера привязана к участку операции, а полнота результата — к её версии требований и фактам. Для текущей версии сервера ни утверждённый ПЗ, ни вызов от начальника с новым UUID операции не доказывают закрытие. Добавлять внешний или внутренний путь записи «подтверждённого» выпуска по такому запросу означало бы заменить источник факта.

### Контракт следующей миграции

Владелец записи — серверный обработчик подтверждённого закрытия. Он получает операцию своего участка, её закреплённую версию, принятые результаты и связи с применёнными строками расхода. После сверки роли и полноты одна транзакция фиксирует закрытие, партии и положительные движения выпуска в действующем складском учёте и рёбра генеалогии. Повтор канонического события сохраняет один эффект. Составные связи удерживают операцию, версию, участок, движение и партии в одной организации. Запись выпуска ссылается на факт, из которого получена, и сохраняет автора и версию. Для ожидания на изготовившем участке отдельный приход не нужен.

Производственное качество оценивается по утверждённым критериям действительной версии. Начальное состояние при отсутствии доказательств — недоступно. Неизвестный грейд остаётся недопустимым там, где он требуется. Применимость варианта без грейдов определяется картой или ПЗ. Пригодность и последующие ограничения должны читаться из канонических фактов качества. При обновлении прежние приходы, планы, оригиналы и остатки сохраняются без обратного вывода о производственном выпуске.

### Проверка и следующий шаг

REST-регрессия отправляет через реальную точку входа два клиентских заявления о результате и закрытии операции для уже утверждённой версии ПЗ. Сервер отклоняет оба запроса до записи события. Ни партия, ни движение не появляются. Локально пройдены сборка сервера, полный набор 17 тестов на свежих PostgreSQL 15 с ограниченной прикладной ролью, существующее обновление 001–006 → 007 → 008 с данными, C0 и deslop TypeScript. Новая миграция, положительный выпуск, проверка потери пригодности и отдельный локальный прогон неизменённых клиентов пропущены. [Проверки текущего PR](https://github.com/LHONE-mf/Production-MF_V2/pull/17/checks).

Подтверждённый выпуск, результаты и расход появятся в последующих срезах Phase I по текущему порядку в начале документа. После выпуска и требуемого допуска подключается подбор с повторной проверкой пригодности при утверждении. Положительный сквозной сценарий и отказ после потери пригодности остаются условиями приёмки .5. [План поставки](25_C0_ACCEPTANCE_AND_DELIVERY.md).

## Парная проверка утверждения ПЗ

Исходный head — `37b2055d53eec87952b4011b11529f016ff155c1`. После согласования правил ОТК одна REST-регрессия проверяет два варианта одной рецептуры на синтетической базе. Зависимый вариант с выбранной входящей позицией получает HTTP 409 с причиной об отсутствии подтверждённых сведений о полуфабрикате. Для той же рецептуры из сырья начальник успешно создаёт ПЗ, а технолог утверждает его обычным решением. До и после каждого варианта совпадают партии, физические количества по позициям, число движений и резервов. [Решение по ОТК](05_DECISION_LOG.md#c215--производственные-задания) · [Текущие проверки PR](https://github.com/LHONE-mf/Production-MF_V2/pull/17/checks).

На ограниченной роли PostgreSQL 15 прошли 17/17 серверных тестов, включая действующие миграции, и deslop TypeScript. Изменён только сценарий испытания. Отдельные локальные прогоны неизменённых клиентов и сборка APK пропущены. Следующий шаг для C2.1.5 — подтверждённый источник выпуска, происхождения и качества, затем положительный подбор и отказ при потере пригодности до утверждения.

### Фактическая приёмка целых складских упаковок — C2.1.8

В Android оператор и мастер видят подтверждённые отправки на свои участки. Упаковка отображается как «Ожидает приёмки» до явного подтверждения фактического места. Сервер записывает автора, время и полное количество принятой упаковки. Из нескольких упаковок можно принять часть. Остальные продолжают ожидать, их количество недоступно. Учёт сохраняет исходные партию, упаковку и действующие ограничения качества. Повтор команды возвращает её квитанцию. При отсутствии связанной отправки сервер сохраняет подтверждение в `waiting_dependency` без прихода. Кладовщик отмечает повреждённые упаковки на складе до выдачи. Такие упаковки остаются на складе, исключаются из подбора и не проходят подтверждение выдачи. Разбор недостачи, возвраты и отдельная офлайн-запись остаются следующими срезами. [PR №45](https://github.com/LHONE-mf/Production-MF_V2/pull/45). [§25](01_BUSINESS_LOGIC_APPROVED_1-83.md) · [A4.6](05_DECISION_LOG.md) · [T06](25_C0_ACCEPTANCE_AND_DELIVERY.md) · [REST](22_C0_OPENAPI.yaml)

### Онлайн-допуск критического замеса и атомарный резерв — C2.1.9

Серверный срез поддерживает выданную стадию критического замеса одной утверждённой партии из сырья. Допуск запрашивает назначенный оператор с действующей сессией одобренного устройства. Сервер использует рецептуру текущего ПЗ и доступный остаток участка, резервирует полный объём атомарно и сохраняет исходную квитанцию. Повтор ключа исторический. Новый ключ с `existingAuthorizationId` перепроверяет назначение, права, устройство, версию, объём, качество и сохранённый резерв. Контекст с неподтверждёнными зависимостями блокируется. Использованный допуск закрыт для нового старта. В PR №46 фактический старт и сохранение отметки его использования оставались открытым клиентским и исполнительным срезом. [§26](01_BUSINESS_LOGIC_APPROVED_1-83.md) · [T03](25_C0_ACCEPTANCE_AND_DELIVERY.md) · [REST](22_C0_OPENAPI.yaml)

PR №46 включён в `candidate/phase-i` на `3d06a0422c7461cbb1f02c247f6bc89b4c846d0e`. Независимое ревью завершилось без блокеров. На этом SHA прошли C0 и C1, включая сервер и веб, Android на эмуляторе и проверку изолированной установки. Локально отдельно проверено применение миграции 020. [PR №46](https://github.com/LHONE-mf/Production-MF_V2/pull/46) · [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48051507521) · [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48051507465).

T03 на синтетическом PostgreSQL с ограниченной ролью подтвердил один полный резерв 8 кг из 10 при двух конкурирующих запросах по 8 кг. После отказа второму запросу физический остаток составляет 10 кг, доступный — 2 кг. При нехватке одного материала сервер не создаёт допуск, резервы по любому материалу или движения. После пополнения новый запрос резервирует оба материала целиком, включая 4 кг первого материала из двух позиций. Повтор потерянного ответа возвращает историческую квитанцию, а свежая проверка сохраняет один резерв. [Серверный журнал T03](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48051507465/job/147426110667).

На предыдущем SHA `4c3d9444222e9c63d0ef833ac27f8a3b1975e409` C1 остановился в существующем Android-сценарии на ожидании «Принята · Android mix». Прежний запуск не повторяли, штатный прогон итогового SHA прошёл. [Прежняя задача Android](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48048635630/job/147416277984).

Следующее действие — сверить контракт фиксации фактического старта и отметки использования допуска назначенным оператором в Android после свежей онлайн-проверки. Физический старт и многопартийный запуск в PR №46 не проверялись.

### Явное онлайн-подтверждение фактического старта — C2.1.9

Назначенный оператор получает личные параметры одной утверждённой партии из сырья. После свежей онлайн-проверки он отдельно подтверждает старт на одобренном устройстве. Сервер повторно проверяет полномочия, назначение, версию, зависимости, качество и действующий резерв. Подтверждение однократно записывает использование допуска, время и автора с устройством. Обычная замена исполнителя до старта и подтверждение сериализуются. Если замена произошла первой, бывший исполнитель теряет право подтвердить старт, а прежний резерв остаётся для отдельного решения. Если старт записан первым, обычная замена до старта отклоняется. [Решение владельца](05_DECISION_LOG.md#c219--фактический-старт-критического-замеса) · [REST](22_C0_OPENAPI.yaml).

Android сохраняет ключ и исходное тело до отправки в шифрованном хранилище сотрудника, устройства, операции и версии. Повтор потерянного ответа допуска восстанавливает историческую квитанцию. Для старта требуется новая онлайн-проверка того же допуска и явное подтверждение. При потере ответа подтверждения клиент вручную запрашивает прежнюю квитанцию в режиме восстановления без создания факта. Если оригинал ещё может поступить, Android сохраняет ключ и тело. При окончательном отсутствии сервер закрывает этот ключ до возврата ответа. Квитанция сообщает о серверной записи. Физический результат, расходы, смена состояния резерва и завершение замеса относятся к последующим срезам. [Протокол](23_C0_EVENT_SYNC_PROTOCOL.md).

Локальная сборка и 26/26 серверных проверок прошли на синтетическом HTTPS/PostgreSQL 16 с ограниченной прикладной ролью. T03 проверил сохранность резерва и отсутствие складских движений, потерю квитанции, блокировку качества и оба порядка с заменой оператора. Первый локальный прогон выявил ошибочную схему query-параметра восстановления. Повтор после исправления прошёл на свежей базе. Android-сценарий проверяет потерю ответов с пересозданием Activity и смену сотрудника. Принудительное завершение процесса и физический старт этим сценарием не покрываются.

Проверки на точном SHA доступны в [PR №47](https://github.com/LHONE-mf/Production-MF_V2/pull/47/checks). Физическую работу, устройства цеха и многопартийный старт проверяют отдельно. Следующий шаг — независимое ревью серверной транзакции и поведения Android при потере обеих квитанций.

Повторное ревью проверяет порядок «восстановление до регистрации → исходное подтверждение → та же квитанция», один факт и неизменный склад. Отдельное ожидание квитанции не запускает работу. На предыдущем SHA `0bc105bebe9d968fd6e9dde4296b1ead25395870` C0 и C1 завершились до начала шагов. [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48205458898) · [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48205458906)

Для исправления прошли локальная сборка и 26/26 проверок на синтетическом HTTPS/PostgreSQL 16 под ограниченной ролью. T03 также проверил, что окончательное отсутствие закрывает ключ даже при повторной доступности исходного допуска в синтетической фикстуре. Android-эмулятора в локальном Business-окружении нет. [Проверки исправленного SHA](https://github.com/LHONE-mf/Production-MF_V2/pull/47/checks).

#### Android в PR №47 · 2026-12-12

На `f9b29ade` [Gradle остановился до компиляции](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48206510824/job/150584843713) при разрешении маркера KSP. [В №46](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48051507465/job/147426111036) те же настройки работали. HTTP-ответ репозитория в журнале отсутствует. Оба адреса Maven Central вернули 200 для [POM маркера](https://repo.maven.apache.org/maven2/com/google/devtools/ksp/com.google.devtools.ksp.gradle.plugin/2.1.10-1.0.31/com.google.devtools.ksp.gradle.plugin-2.1.10-1.0.31.pom) и JAR реализации.

В изолированной проверке Gradle 8.11.1 без доступа к маркеру исходный запрос завершился той же ошибкой. С прямым выбором указанного в POM модуля `symbol-processing-gradle-plugin` задача `help` прошла. Версия берётся из прежнего объявления плагина. [Серверный T03](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48206510824/job/150584884095) проверил один факт и отсутствие списания. Локально KVM отсутствует. Сборку и потерю обеих квитанций со сменой сотрудника и пересозданием Activity проверяет [Android в C1 на новой ревизии](https://github.com/LHONE-mf/Production-MF_V2/pull/47/checks).

На `9efefdc11af5b1bbe7441d3fc39fb0d837df1183` дерево PR и merge `57d47908` совпало (`bfcffefa2f85747dd9024fb82da14bbf2b12a717`). [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48960205724), [T03](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48960205791/job/150587410076) и сборка Android прошли. [C1 на эмуляторе](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48960205791/job/150587410047) остановился в OperatorQueueTest при ожидании 8 кг после возврата Wi-Fi. Прокси зафиксировал один ответ 201. До проверки старта тест не дошёл.

Теперь тест дожидается второй квитанции до поиска количества в интерфейсе. В исходной синтетической организации резервов нет. После допуска и подтверждения SQL требует один использованный допуск оператора А, одну запись подтверждения и целый резерв 1 кг при физических 2 кг. Сравнение позиций и движений до и после сохраняется с отдельной проверкой приёмки упаковки.

[На `7ceb0aa`](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48961140781/job/150590388928) прокси получил два ответа 201, проверки 8 кг и очереди прошли. Эмулятор не нашёл «Партия: 1 kg» после открытия параметров. Локально на той же фикстуре через HTTPS-прокси с PostgreSQL 15 и ограниченной прикладной ролью GET вернул 1 kg, повтор после обрыва первого ответа допуска вернул историческую квитанцию без токена подтверждения. В instrumentation добавлена отдельная проверка пути и статуса GET перед поиском массы на экране.

[На `7b41ebe`](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48962321570/job/150594126528) эмулятор не показал сообщение об отзыве участка мастера. После выбора участка тест теперь ждёт нового успешного чтения очереди и повторно проверяет кнопку. Локально через тестовый HTTPS-прокси на PostgreSQL 15 после обрыва обоих ответов прошли восстановление допуска, свежая проверка и восстановление подтверждения с исходными ключами. SQL подтвердил один старт, резерв 1 кг и физический остаток 2 кг. В этом локальном прогоне использована синтетическая сессия без Android.

[На `f664c53`](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48963185563/job/150596897351) при первом входе оператора тест не нашёл «Учебная выданная операция». До отзыва участка и старта этот прогон не дошёл. Для проверки экрана на API 35 тест обновляет кеш accessibility перед чтением окна. В диагностику попадают только заранее перечисленные подписи интерфейса.

[На `ddcf9ed`](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48963931605/job/150599283771) эмулятор прошёл смену А → Б → А, восстановление допуска и свежую проверку. Прокси оборвал первый ответ подтверждения (200). После второго пересоздания Activity GET параметров вернул 200, но кнопка восстановления не появилась. Начальная загрузка сама меняла ключ эффекта через полученный список участков и запускала повторное чтение со сбросом формы. Из ключа убран вычисленный участок. Явный выбор, смена сессии, сети и видимости, ручное и периодическое обновления сохранены. Тест Compose проверяет одно начальное чтение до ручного обновления.

[На `0a5f7c3`](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48964834733/job/150602129142) Compose зафиксировал два начальных чтения. После отзыва участка мастера вместо сообщения об отзыве появилась пустая очередь. Эффект загрузки теперь получает то же значение видимости, что было в его ключе при композиции. Пока профиль перепроверяется, в пределах текущей сессии сохраняется только явно выбранный идентификатор участка. Содержимое очереди и команды скрыты, принадлежность участка заново проверяется через сервер.

[На `000fefd`](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48965666479/job/150604763892) прошли проверка одного чтения и отзыв участка. После А → Б → А прокси увидел GET параметров с 200, но тест не нашёл восстановление допуска. Периодическое чтение раз в 15 секунд удаляло форму даже при неизменном ответе. Теперь оно заменяет снимок при успехе и очищает при ошибке. Ручное обновление, смена сети, видимости, сотрудника и выбранного участка по-прежнему сбрасывают снимок. Перед восстановлением обеих квитанций тест проверяет ответ параметров и массу на экране.

[На `8272b65`](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48966559486/job/150607545473) оба POST запроса материалов получили 201, но диалог не показал 8 кг. После включения Wi-Fi тест проверяет доступность синтетического HTTPS-сервера до и после трёх секунд без изменений сети в пределах существующего тайм-аута. Число POST, исходный ключ, тело, ответ и видимое количество остаются обязательными.

[На `466d97d`](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48967399726/job/150610214980) после А → Б → А параметры вернулись с 200, при поиске массы тест увидел повторную загрузку и кнопку открытия. Android сообщает об изменениях свойств даже для того же подключения. Раньше каждое уведомление сбрасывало форму. В WifiApi теперь различаются идентификаторы сетей, пригодность Wi-Fi и VPN. Потеря сети и непригодный транспорт по-прежнему отменяют связанные запросы, VPN отменяет все. Выбор сети, проверка до и после передачи, привязка сокета и TLS не менялись. В WifiPolicyTest добавлена проверка повторных уведомлений, смены маршрута, VPN и переподключения.

#### C2.1.9 · Результат проверки на эмуляторе 2026-12-12

На `f421ab2445b32eb2543e2931c0856ce983361e5e` прошли [C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48968455365) и [C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48968455362). GitHub проверил merge `2d51db4579ec3bc52887a2f42c8cd05c35165f84` с базой `3d06a042`. Дерево merge и head одинаковое — `f6f6bf9ed2733d35b736c9d248a55b2c18d035da`.

| Контракт | Фактический результат |
| --- | --- |
| №31, 33, A3.9, A5.17–18, A7.2 | [Android 15, API 35](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48968455362/job/150613543339), синтетический HTTPS-сервер и PostgreSQL 15. Отдельный запуск OperatorQueueTest и OperatorQueueSessionTest завершился `OK (2 tests)`. Прокси оборвал первый ответ допуска. После пересоздания Activity сотрудник Б не увидел параметры и восстановление сотрудника А. Вернувшийся А получил прежнюю квитанцию без токена и выполнил свежую проверку с тем же резервом. |
| №36, A4.1, A6.1, решение от 09.12 | После явного подтверждения, обрыва второго ответа и повторного пересоздания Activity восстановлены исходный ключ, тело и время старта. SQL подтвердил один использованный допуск, одну запись подтверждения, 1 кг в резерве при физических 2 кг и отсутствие списания. Отдельно проверена приёмка одной упаковки 2 кг. [Серверные тесты](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/48968455362/job/150613543136) прошли 27/27, включая T03. |

Оба отдельных прогона отката завершились `OK (1 test)` каждый. Пересоздание Activity не проверяет принудительное завершение процесса. Физическая приёмка, офлайн-завершение замеса (№34–35), сквозной Test по A8.4 и решение о продвижении кандидата остаются отдельными этапами.
