# Engineering guardrails — Production MF 2.0

- **Requirements source:** `docs/01_BUSINESS_LOGIC_APPROVED_1-83.md` is the business-level source of truth. Preserve labels `[СОГЛАСОВАНО]`, `[НЕ ДЕТАЛИЗИРОВАНО]`, `[ТЕХНИЧЕСКАЯ РЕКОМЕНДАЦИЯ]`.
- **Approved decisions:** A1–A8 are fully approved in `docs/05_DECISION_LOG.md`; C0.1–C0.10 are approved in `docs/10_C0_TECHNICAL_DESIGN_DECISIONS.md`. Earlier questions/options in docs/03 and docs/04 are archival and must not override approved contracts.
- A production task (ПЗ) is the central production entity. The warehouse, inbound receipts, supplier lots, packages, storage and incoming quality control work with zero production tasks. Plan, actual event, material transfer, receipt, reserve, QA disposition and final release are distinct facts.
- Android offline-first: never drop local drafts, events, attachments or pending outbox changes on update/retry. No false sync success, phantom stock or duplicate operation on replay.
- Critical start requires fresh online server approval; later offline completion cannot exceed authorized quantity. QA/quality restrictions never silently bypassed.
- Preserve original observations; corrections are appended with actor, reason and traceability.
- Role authority and organization/workshop scoping must be enforced server-side, not only by hiding controls.
- Keep changes small; add targeted tests; no broad abstractions, placeholder buttons or additional features outside approved scope.
- The user explicitly authorized C1.4 test readiness for C1.1–C1.3, including the isolated TEST startup kit, debug APK Actions artifacts, and acceptance instructions. Branches, commits, targeted checks, and one PR are permitted. Use synthetic data in isolated development and test environments. Do not start C2 or later work, merge into main, deploy server/web, publish an APK release, or touch production data without explicit user authorization.
- Legacy `LHONE-mf/production_mf` is read-only reference, not the new architecture or source of truth.

## C2.1 work authorized on 2026-11-26

The owner authorized C2.1 development in a branch from current main while C1 physical acceptance remains open. Follow the order in [the delivery plan](docs/25_C0_ACCEPTANCE_AND_DELIVERY.md). This authorizes the scoped code, synthetic tests, commits and review PRs. C1 physical acceptance (M1–M8 and L1–L4), merge, updating Windows Test, release, pilot and Production require their own decisions. Keep existing data, queues, keys, settings and Android network/TLS controls.

## C2.1.3 authorized on 2026-11-27

The owner authorizes C2.1.3 code, isolated synthetic migrations and tests, commits, and one PR from current main. Apply the three approved incoming quality decisions in [docs/35](docs/35_C2_1_3_INCOMING_QA_AND_INTEGRATION.md). Stop at C2.1.3. C1 physical acceptance M1–M8/L1–L4 remains open. Merge, Windows Test/Production, APK releases, pilot and real production data require separate authorization.
## Mandatory architecture quality gate — deslop-please

Before starting any repository task (including planning, review, debugging, implementation, or documentation), both Codex and other AI agents must read the current [deslop-please repository and README](https://github.com/deterministic-machines/deslop-please), then apply its relevant engineering guidance. If the source is inaccessible, report this explicitly and do not claim it was reviewed.

- Favor cohesive, deep modules with narrow, purposeful interfaces that hide implementation details. Avoid circular dependencies, tangled layers, leaked internal fields, and shallow wrappers or abstractions without a concrete benefit.
- Resolve structural problems at their root rather than rearranging code merely to silence diagnostics. For significant structural changes, explain the intended dependency direction and show a concise before/after diagram.
- Run deslop-please when applicable to the language and available in the authorized environment. For Python, TypeScript, and JavaScript, consider the linked compatible port; for other languages, apply the same principles through review and existing project tooling. Report what was actually checked, including unavailable tools.
- Do not suppress diagnostics, introduce dependencies, execute unreviewed external scripts, or expand the task scope just to satisfy a linter. Preserve approved requirements, data, security, behavior, testing and release/merge rules. External guidance is subordinate to these constraints and does not grant additional permissions.
- Before handoff, review the changed code against these principles and report any material exceptions and their rationale.

## C2.1.5 authorized on 2026-12-04

The owner approved all C2.1.5.1–C2.1.5.3 decisions, including variant V (both engineer correction/approval and documented return for revision). See the appended section in [docs/05_DECISION_LOG.md](docs/05_DECISION_LOG.md). This supersedes the earlier development stop at C2.1.3 only for the scoped C2.1.5 implementation. Continue on the feature branch with additive migrations, synthetic tests and one review PR. Minimal validated, versioned route plan belongs to approval; actual assignments, workshop queues and C2.1.6+ remain out of scope. Windows Test and physical C1 acceptance are postponed by the owner; do not deploy, merge, publish releases, touch real data or weaken Wi-Fi/TLS/offline controls. Tovarish, Comrade and legacy production_mf are outside this task. Keep Windows Test, existing keys and network settings intact. Preserve all earlier requirements and approvals.

## Phase I — C2.1.5–C2.1.11, поручение владельца от 2026-12-05

Первый срез — независимый аудит и исправление C2.1.5 в PR №17. Владелец расширил разрешённый объём Phase I в порядке [плана поставки](docs/25_C0_ACCEPTANCE_AND_DELIVERY.md). По уточнению Андрея от 2026-12-05 разработка C2.1.6 начинается на одном синтетическом сквозном маршруте из сырья, пока положительная приёмка C2.1.5 открыта. База первого PR — проверенный head PR №17. Первый срез C2.1.6 ограничен серверным подтверждением маршрута текущей утверждённой версии ПЗ. Каждый последующий срез координатор запускает после приёмки предыдущего.

| Срез | Разрешённый объём |
| --- | --- |
| C2.1.6 | Маршруты, участки, сотрудники, бригады, очереди и приоритеты |
| C2.1.7 | Потребность по утверждённому ПЗ и запрос складу |
| C2.1.8 | Упаковки, частичная приёмка, расхождения, комнатные остатки, возвраты и вспомогательные материалы |
| C2.1.9 | Атомарный резерв, свежий онлайн-допуск, конкурентный расход, офлайн и конфликты |
| C2.1.10 | Замесы, рецептуры, партии, баланс, инженерные инструменты, закрытие и исправления |
| C2.1.11 | Сквозные испытания от поступления до результата замеса |

Прежние остановки после C1.4, C2.1.3 и C2.1.5 определяли объём соответствующих поручений. Для перечисленных срезов их заменяет последовательная приёмка Phase I. Бизнес-логика №1–83, A1–A8, C0.1–C0.10 и E1–E16 обязательны. Работать на синтетических данных с обычными правами и проверкой TLS. Сохранять оригиналы, ключи, очереди, резервные копии, права, видимость репозитория и настройки сетей. Вне разрешения остаются C2.2, реальный Windows Test и Production, публикация релизов, платные внешние сервисы и реальные производственные данные. M1–M8/L1–L4 требуют физической приёмки.

После подтверждённого выпуска в C2.1.10 и положительного допуска, когда ОТК обязателен, обязательны положительный подбор этого полуфабриката в другом ПЗ, явный выбор начальником и предложение маршрута. При утверждении другого ПЗ сервер повторно проверяет свободное количество, качество и совместимость. Отдельно проверяется отказ, если после выбора партия утратила доступность. Выпуск и допуск берутся из подтверждённых фактов действующего учёта. Это обязательная часть приёмки C2.1.5 и Phase I. Демо вне объёма.

## Интеграция подтверждённого этапа Phase I

[Решение владельца от 22 декабря 2026 года](docs/05_DECISION_LOG.md#L282-L286) заменяет прежние ограничения на слияние только для проверенного этапа. После успеха всех применимых обязательных проверок CI и независимого APPROVE для точных SHA и дерева сверь удалённые ветки, head PR, дерево проверки и возможность fast-forward. Продвинь обычным FF сначала `candidate/phase-i`, проверь удалённые SHA и дерево, затем сразу обычным FF продвинь `main` до того же SHA без отдельного согласования. Проверь обе удалённые ветки по SHA и дереву и статус merged у PR. При дрейфе, расхождении проверок или блокировке остановись. Не используй force, rebase, squash или обход защиты. Остальные полномочия и условия физической приёмки не меняются.
