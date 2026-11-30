# Архитектурный аудит Production MF 2.0

База [e4caf0d](https://github.com/LHONE-mf/Production-MF_V2/tree/e4caf0d29b52d0267d7e23e45335b56c455828c3), main. Итоговый код и проверка CI в [024435f](https://github.com/LHONE-mf/Production-MF_V2/commit/024435fcf33a065fff27e89c453f65a515425163). SHA отчёта указан в PR из audit/server-module-boundaries. [Базовый CI C1](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/45942262750) и [CI C0](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/45942262888) успешны на базовом SHA.

## Область

Проверены серверный вход server/src/main.ts, Fastify buildApp, серверные модули, React main.tsx и Android MainActivity/FoundationModel, DraftSync, PrivateBackup и QueueDelivery. Сверены утверждённые №1–83, A1–A8, C0.1–C0.10, E1–E16 и статус в docs/25, 32–35. C1 M1–M8 и L1–L4 остаются физической приёмкой. На main есть 006 и отдельные модули номенклатуры, склада и техкарт. Входной ОТК по согласованному C2.1.3 находится в [PR #13](https://github.com/LHONE-mf/Production-MF_V2/pull/13), отдельный SHA d331890a. Его CI относится только к его ветке. Правило чтения deslop-please находится в [открытом PR #14](https://github.com/LHONE-mf/Production-MF_V2/pull/14), поэтому здесь действует существующий процесс согласования.

## Находки

| ID | Категория и приоритет | Доказательство и действие |
| --- | --- | --- |
| MF-01 | module-cycle, P1, исправлено | В базовом drafts.ts:4–10, 76–99 и 377 объединены обработка, конверт и контекст маршрута. catalog.ts:2, inventory.ts:5 и private-backups.ts:5 импортируют типы из drafts, который сам импортирует эти модули. Правки подписи или интеграции тянули за собой контекст черновиков. Runtime-импорты уже образовывали DAG. Конверт и подпись принадлежат sync-event.ts, три общие функции доступа относятся к route-access.ts. Роли, ACK, порядок и результат записи проверены на PostgreSQL. |
| MF-02 | field-leak, P2, исправлено | Базовая registerPrivateBackups принимала весь Hooks, включая DB, состояние синхронизации и профиль. Использовала две операции доступа и свои параметры соединения и криптографии. PrivateBackupOptions описывает именно этот контракт, а App оставляет поля сессии у себя. Проверки восстановления и доступа прошли. |
| MF-03 | tangle, P1, остаток | MainActivity.kt содержит FoundationModel и маршруты Compose. FoundationModel координирует переходы сессий, доступ к локальному профилю и фоновую доставку вместе с состоянием экрана. DraftSync.kt и QueueDelivery.kt уже содержат отдельные пути синхронизации. Следующий срез — тест смены профиля с очередью, затем граница управления сессией. Понадобятся Android-приёмка и сверка с PR #13. |
| MF-04 | tangle, P2, остаток | buildApp регистрирует отдельные доменные модули, но также содержит SQL и обработчики жизненного цикла сотрудников и устройств. Выделение этого целиком потребует сохранения транзакций, порядка middleware и отзывов. Параллельный PR трогает app.ts. В вебе main.tsx остаётся общим экранным входом, а техкарты уже вынесены. Свидетельств второго складского источника истины в этих путях нет. |

```text
До:   app → drafts ⇄ catalog, inventory, private-backups
      tech-cards ── типы ──→ drafts
После: app → drafts → private-backups → sync-event → catalog, inventory
       drafts → sync-event
       drafts, private-backups, catalog, inventory, tech-cards → route-access
```

Обратные рёбра до изменения были типовыми. Оригинальный deslop-please 0.2.0 (deab9f15) учитывает их и показал одну сильно связанную компоненту из четырёх модулей → ноль. Ручная проверка ES-импортов подтвердила ноль циклов исполнения до и после. В проверенной области сервера и веба для tangle, field-leak и shallow-module линтер не выдал диагностик. MF-02 подтверждён чтением сигнатуры. Не измерялись Kotlin-циклы и обращения через Android callback/DI/JNI. Для этой ревизии нет Graphify. Схемы подписываемых полей, SQL, JS API, маршрутизация клиента и одобренные документы не редактировались.

## Проверки

- До и после: `npm ci --ignore-scripts --no-audit --no-fund` (одна установка по lockfile), `npm run typecheck`, `npm run build`. Веб успешно собран. Отдельной web test-команды нет. Браузерный smoke на синтетическом HTTPS localhost проверил вход, смену временного пароля, вкладки номенклатуры, склада и черновиков, выход.
- До и после: `APP_DB_ROLE=c11_app node --test server/dist/foundation.test.js` с C11_TEST_OWNER_URL и C11_TEST_APP_URL на отдельный контейнер postgres:15. 13/13. Проверены чистая миграция, ограничения роли, права, повторы и конфликты, восстановление очереди, независимое поступление и версии техкарт. `psql --single-transaction -f docs/21_C0_POSTGRES_SCHEMA.sql` и `psql -f .github/checks/c0.sql` прошли в отдельной пустой схеме. `pg_dump -Fc` → `pg_restore --exit-on-error` в новую БД сохранили три подтверждённых синтетических архива.
- `python3 .github/checks/c0.py` с openapi-spec-validator 0.7.2 — 65 операций, 6 примеров, 8 проверок событий/квитанций, 83 строки прослеживаемости. `python3 .github/checks/test_artifact_policy.py` — 9/9.
- `deslop-please --lang typescript --json` до и после, без allowlist. Закреплённый выпуск с SHA-256 добавлен в существующий server-web CI. Для ежедневной проверки с установленным 0.2.0 запускать `deslop-please --lang typescript` из корня.
- Локальный Android SDK и устройство отсутствовали. Android JVM, сборку и эмулятор на финальной ревизии сверять в PR CI. Физическую приёмку выполнить по docs/31, включая Wi-Fi, отзыв доступа, смену пользователя, очередь, восстановление и миграцию на синтетическом устройстве. Windows Test, ключи и рабочие среды в аудит не включались. [Первый PR-прогон Android](https://github.com/LHONE-mf/Production-MF_V2/actions/runs/46389018902/job/141746496820) собрал оба APK и выполнил JVM-тесты, затем эмулятор завершился до инструментации из-за раздела userdata. Взята проверенная на PR #13 настройка Android 35 AOSP с явным размером раздела 2 ГБ. Тестовые команды сохранены.

Ревью изменений маршрутов: общая проверка доступа в app/route-access, неизменяемый конверт в sync-event, обработка в соответствующем модуле. Сверять точные подписанные поля и повторы с серверными тестами. Для изменений Android читать существующие проектные навыки и применимые A-подпункты.
