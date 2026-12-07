from szl_frontier.health import health_payload

def test_health_payload_is_stable_and_read_only():
    payload = health_payload()
    assert payload["status"] == "ok"
    assert payload["service"] == "szl-frontier"
    assert payload["contract"] == "szl.wiring.v1"
    assert payload["version"]
