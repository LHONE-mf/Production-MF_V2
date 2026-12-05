"""Run against a fresh local HTTPS test server populated by foundation.test.ts.
Pass its origin, synthetic organization UUID and PEM test CA as positional arguments.
Requires Python Playwright with Firefox and NSS certutil.
Use the synthetic credentials from the server suite on a disposable Test install.
"""
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlparse
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright

origin, organization, ca = sys.argv[1:]
parsed = urlparse(origin)
assert parsed.scheme == "https" and parsed.hostname in {"localhost", "127.0.0.1"}


def login(engine, directory, account, password):
    profile = Path(directory, account)
    profile.mkdir()
    database = "sql:" + str(profile)
    subprocess.run(["certutil", "-N", "-d", database, "--empty-password"], check=True)
    subprocess.run(["certutil", "-A", "-d", database, "-n", "Audit CA", "-t", "C,,", "-i", ca], check=True)
    context = engine.firefox.launch_persistent_context(profile, viewport={"width": 390, "height": 844})
    page = context.pages[0]
    page.goto(origin)
    expect(page.get_by_text("Test", exact=True)).to_be_visible()
    page.get_by_label("Идентификатор организации").fill(organization)
    page.get_by_label("Логин").fill(account)
    page.get_by_label("Пароль", exact=True).fill(password)
    page.get_by_role("button", name="Войти").click()
    expect(page.get_by_role("button", name="Выйти")).to_be_visible()
    return page


def button(page, name):
    return page.get_by_role("button", name=name, exact=True)


def save_edit(page, title, reason, expected_status):
    page.get_by_label("Название", exact=True).fill(title)
    page.get_by_label("Причина изменения").fill(reason)
    with page.expect_response(lambda res: res.url.endswith("/versions") and res.request.method == "POST") as result:
        button(page, "Сохранить версию").click()
    assert result.value.status == expected_status, (result.value.status, expected_status)
    return result.value.json()


def decide(page, name, reason, expected_status=200):
    button(page, name).click()
    page.get_by_label("Причина или комментарий").fill(reason)
    with page.expect_response(lambda res: res.url.endswith("/decision") and res.request.method == "POST") as result:
        button(page, "Подтвердить решение").click()
    assert result.value.status == expected_status
    return result.value.json()


with TemporaryDirectory() as directory, sync_playwright() as engine:
    chief = login(engine, directory, "chief", "Chief-Locally-Set")
    tech = login(engine, directory, "test-technologist", "Synthetic-Role-technologist-Changed")
    chief.reload()
    button(chief, "Личные черновики ПЗ").click()
    button(chief, "Новый черновик").click()
    title = "Проверка возврата " + uuid4().hex
    chief.get_by_label("Название", exact=True).fill(title)
    button(chief, "Сохранить черновик").click()
    expect(chief.get_by_text("Подтверждённая ревизия 1")).to_be_visible()
    chief.get_by_label("Способ создания").select_option("copy")
    source = chief.get_by_label("Исходное ПЗ")
    source.select_option(label=source.locator("option").filter(has_text="· Копия").first.inner_text())
    chief.get_by_label("Количество", exact=True).fill("2")
    chief.get_by_label("Единица", exact=True).fill("шт")
    button(chief, "Сохранить черновик").click()
    expect(chief.get_by_text("Подтверждённая ревизия 2")).to_be_visible()
    button(chief, "Проверить полноту").click()
    expect(chief.get_by_text("План прошёл проверку полноты.")).to_be_visible()
    button(chief, "Направить технологу").click()
    button(tech, "Обновить ПЗ").click()
    for page in (chief, tech):
        page.get_by_role("button", name="· " + title).click()

    button(chief, "Изменить требования").click()
    button(tech, "Изменить требования").click()
    version = save_edit(tech, title + " v2", "Уточнение технолога", 200)["currentVersionId"]
    button(chief, "Обновить ПЗ").click()
    expect(chief.get_by_role("heading", name="· " + title + " v2")).to_be_visible()
    conflict = save_edit(chief, title + " предложение", "Параллельная правка", 409)
    assert conflict["code"] == "version_stale" and conflict["currentVersionId"] == version
    button(chief, "Закрыть").click()
    for cycle in ("первый", "второй"):
        reason = "Комментарий технолога — " + cycle
        decide(tech, "Вернуть на доработку", reason)
        button(chief, "Обновить ПЗ").click()
        expect(chief.get_by_text("Замечание технолога · " + reason, exact=True)).to_be_visible()
        expect(button(chief, "Направить повторно")).to_be_disabled()
        button(chief, "Изменить требования").click()
        save_edit(chief, title + " " + cycle, "Исправление", 200)
        decide(chief, "Направить повторно", "")
        button(tech, "Обновить ПЗ").click()
        expect(button(tech, "Утвердить")).to_be_enabled()
    approved = decide(tech, "Утвердить", "")
    assert approved["status"] == "approved" and approved["approvedVersionId"] == approved["currentVersionId"]
    assert sum(v["proposal"] for v in approved["versions"]) == 1
    tech.context.close()
    chief.context.close()
    print("PASS: HTTPS, copy draft, stale edit, two returns, resubmission and approval")
