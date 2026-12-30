from pathlib import Path
import re

from jsonschema import Draft202012Validator, FormatChecker
from openapi_spec_validator import validate
import yaml


class UniqueKeyLoader(yaml.SafeLoader):
    def construct_mapping(self, node, deep=False):
        keys = [self.construct_object(key, deep=deep) for key, _ in node.value]
        if len(keys) != len(set(keys)):
            raise ValueError(f"Duplicate YAML key at {node.start_mark}")
        return super().construct_mapping(node, deep)


def mappings(value):
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from mappings(child)
    elif isinstance(value, list):
        for child in value:
            yield from mappings(child)


docs = Path("docs")
api = yaml.load((docs / "22_C0_OPENAPI.yaml").read_text(), Loader=UniqueKeyLoader)
validate(api)
schemas = api["components"]["schemas"]
operations = [operation for methods in api["paths"].values() for operation in methods.values()]
assert len(operations) == len({operation["operationId"] for operation in operations})

examples = 0
for node in mappings(api):
    if "$ref" in node:
        resolved = api
        assert node["$ref"].startswith("#/")
        for key in node["$ref"][2:].split("/"):
            resolved = resolved[key]
    if "schema" in node:
        values = [e["value"] for e in node.get("examples", {}).values()]
        if "example" in node:
            values.append(node["example"])
        for value in values:
            schema = {**node["schema"], "components": {"schemas": schemas}}
            Draft202012Validator(schema, format_checker=FormatChecker()).validate(value)
            examples += 1

push = api["paths"]["/sync/events"]["post"]
covered_types = {name for group in push["x-event-access"] for name in group.split(", ")}
assert covered_types == set(schemas["Event"]["properties"]["type"]["enum"])
event_schema = {"$ref": "#/components/schemas/Event", "components": {"schemas": schemas}}
event_validator = Draft202012Validator(event_schema)
receipt = push["requestBody"]["content"]["application/json"]["example"]
for field in ("physicalActionId", "offlineProof"):
    assert not event_validator.is_valid({k: v for k, v in receipt.items() if k != field})
assert not event_validator.is_valid({**receipt, "payload": {**receipt["payload"], "quantity": "0"}})
basis = receipt["eventId"]
document = {k: v for k, v in receipt.items() if k != "physicalActionId"}
historical = {"reservationId": basis, "reason": "Сверка"}
document.update(type="reserve_reconciled", payload=historical)
assert event_validator.is_valid(document)
measured = {**historical, "stage": "measured", "unit": "kg", "physicalQuantity": "17",
            "reservedRemaining": "15", "actualRemaining": "16"}
document.update(versionId=basis, startAuthorizationId=basis, dependencies=[basis], payload=measured)
expense = {**document, "type": "material_consumed", "physicalActionId": basis, "payload": {
    "operationId": basis, "reservationId": basis, "positionId": basis, "lotId": basis, "handlingUnitId": basis,
    "unit": "kg", "expectedReservedRemaining": "15", "quantity": "1", "remainingObserved": "16", "lossObserved": "0",
}}
for event in (document, expense):
    assert event_validator.is_valid(event)
    for field in event["payload"]:
        assert not event_validator.is_valid({**event, "payload": {k: v for k, v in event["payload"].items() if k != field}})
    assert not event_validator.is_valid({**event, "dependencies": []})
    assert not event_validator.is_valid({k: v for k, v in event.items() if k != "startAuthorizationId"})
ack = {k: v for k, v in document.items() if k not in ("deviceId", "deviceSignature", "offlineProof")}
assert not event_validator.is_valid(ack)
assert event_validator.is_valid({**ack, "payload": {**measured, "stage": "acknowledged"}})
release = {**ack, "type": "reserve_released", "files": [], "payload": {
    **historical, "reconciliationEventId": basis, "conflictId": basis, "accountingOnly": True,
    "snapshot": "a" * 64, "sources": [basis], "variants": [],
}}
assert event_validator.is_valid(release)
for change in ({"dependencies": []}, {"physicalActionId": basis}, {"deviceId": basis},
               {"payload": {**release["payload"], "accountingOnly": False}}):
    assert not event_validator.is_valid({**release, **change})
draft = {
    **{k: v for k, v in receipt.items() if k != "physicalActionId"},
    "type": "draft_saved", "payload": {
        "draftId": receipt["payload"]["transferId"], "baseRevision": 0,
        "spec": {"title": "", "description": "Черновик", "projectParameters": {"version": 1}},
    },
}
assert event_validator.is_valid(draft)
assert not event_validator.is_valid({**draft, "physicalActionId": receipt["physicalActionId"]})
assert not event_validator.is_valid({**draft, "payload": {**draft["payload"], "spec": {"title": ""}}})
inbound_fields = {
    "positionId": receipt["eventId"], "lotId": receipt["eventId"], "itemId": receipt["eventId"],
    "lotNumber": "Synthetic", "locationId": receipt["eventId"], "quantity": "2",
    "supplier": "Synthetic", "arrivedAt": receipt["occurredAt"],
    "packaging": [{"handlingUnitId": receipt["eventId"], "code": "test", "kind": "bag", "quantity": "2"}],
}
v2 = {**receipt, "type": "inventory_inbound", "envelopeVersion": 2, "dependencies": [], "files": [],
      "payload": {**inbound_fields, "arrivalAtCapture": True, "anchorUncertaintyMillis": 100}}
assert event_validator.is_valid(v2)
assert not event_validator.is_valid({**v2, "envelopeVersion": 1})
assert not event_validator.is_valid({**v2, "payload": {**v2["payload"], "inputCheckRequired": False}})
assert event_validator.is_valid({**v2, "envelopeVersion": 1, "payload": {**inbound_fields, "inputCheckRequired": False}})
assert not event_validator.is_valid({**draft, "envelopeVersion": 2})
planned = {**draft, "envelopeVersion": 3, "payload": {
    **draft["payload"], "spec": {**draft["payload"]["spec"], "orderPlan": {"route": {"mixing": False}}}
}}
assert event_validator.is_valid(planned)
assert not event_validator.is_valid({**planned, "payload": {
    **planned["payload"], "spec": {
        **planned["payload"]["spec"], "orderPlan": {"route": {"mixing": True, "mixingStage": "Замес"}},
    },
}})
assert not event_validator.is_valid({**planned, "envelopeVersion": 1})
assert not event_validator.is_valid({**draft, "envelopeVersion": 3})
assert not event_validator.is_valid({**v2, "envelopeVersion": 3})
counts = schemas["ReceiptStatus"]["properties"]
status_enum = set(counts["processingStatus"]["enum"])
assert counts["deliveryStatus"]["enum"] == ["received"]
ddl = (docs / "21_C0_POSTGRES_SCHEMA.sql").read_text()
processing = ddl.split("CREATE TABLE event_processing (", 1)[1].split("\n);", 1)[0]
assert status_enum == set(re.findall(r"'([^']+)'", re.search(r"status IN \(([^)]+)\)", processing)[1]))
ack_example = push["responses"]["202"]["content"]["application/json"]["example"]
ack = Draft202012Validator({"$ref": "#/components/schemas/ReceiptStatus", "components": {"schemas": schemas}})
assert not ack.is_valid({**ack_example, "reasonCode": "file_required"})
assert not ack.is_valid({k: v for k, v in ack_example.items() if k != "reasonCode"})

approved = (docs / "01_BUSINESS_LOGIC_APPROVED_1-83.md").read_text().split("## 31.", 1)[1].split("## 32.", 1)[0]
trace = (docs / "26_C0_TRACEABILITY.md").read_text()
expected = re.findall(r"^\| (\d+) \| (.*?) \|$", approved, re.M)
actual = re.findall(r"^\| (\d+) \| (.*?) \| ", trace, re.M)
assert expected == actual and [int(n) for n, _ in actual] == list(range(1, 84))

for number in range(20, 27):
    (path,) = docs.glob(f"{number}_C0_*")
    text = path.read_text()
    assert "ПРОЕКТ — НА ТЕХНИЧЕСКОЙ ПРИЁМКЕ" in text
    for link in re.findall(r"\]\((\d[^)#]+)", text) if path.suffix == ".md" else []:
        assert (docs / link).is_file(), link

print(f"OpenAPI 3.1, {len(operations)} operations, {examples} examples, event and receipt schema checks and 83 trace rows: OK")
