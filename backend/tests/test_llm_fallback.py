import asyncio
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.config import settings
from app.main import app
from app.services import llm


def _fake_response(content: str, finish_reason: str = "stop"):
    return SimpleNamespace(
        choices=[
            SimpleNamespace(
                finish_reason=finish_reason,
                message=SimpleNamespace(content=content),
            )
        ]
    )


@pytest.fixture(autouse=True)
def _clean_stats_and_settings(monkeypatch):
    llm.reset_llm_stats()
    monkeypatch.setattr(settings, "llm_provider", "openai")
    monkeypatch.setattr(settings, "llm_fallback_enabled", True)
    monkeypatch.setattr(settings, "llm_fallback_providers", "deepseek")
    monkeypatch.setattr(settings, "openai_api_key", "sk-openai-test")
    monkeypatch.setattr(settings, "openai_base_url", "https://example-openai.test/v1")
    monkeypatch.setattr(settings, "openai_model", "model-primary")
    monkeypatch.setattr(settings, "deepseek_api_key", "sk-deepseek-test")
    monkeypatch.setattr(settings, "deepseek_base_url", "https://example-deepseek.test/v1")
    monkeypatch.setattr(settings, "deepseek_model", "model-fallback")
    yield
    llm.reset_llm_stats()


def test_chat_json_primary_success_records_stats_without_fallback(monkeypatch):
    called_providers: list[str] = []

    def fake_completion(client, **kwargs):
        called_providers.append(kwargs["model"])
        return _fake_response('{"ok": true}')

    monkeypatch.setattr(llm, "_completion", fake_completion)
    result = llm.chat_json("sys", "user")

    assert result == {"ok": True}
    assert called_providers == ["model-primary"]

    stats = llm.get_llm_stats()
    bucket = stats["providers"]["openai:model-primary"]
    assert bucket["calls"] == 1
    assert bucket["successes"] == 1
    assert bucket["failures"] == 0
    assert bucket["fallbacks_triggered"] == 0
    assert bucket["fallback_hits"] == 0
    assert "deepseek:model-fallback" not in stats["providers"]


def test_chat_json_falls_back_on_balance_or_timeout_error(monkeypatch):
    called_models: list[str] = []

    def fake_completion(client, **kwargs):
        model = kwargs["model"]
        called_models.append(model)
        if model == "model-primary":
            raise RuntimeError("Error code: 402 - insufficient balance")
        return _fake_response('{"recovered": true}')

    monkeypatch.setattr(llm, "_completion", fake_completion)
    result = llm.chat_json("sys", "user")

    assert result == {"recovered": True}
    assert called_models == ["model-primary", "model-fallback"]

    stats = llm.get_llm_stats()
    primary = stats["providers"]["openai:model-primary"]
    fallback = stats["providers"]["deepseek:model-fallback"]
    assert primary["failures"] == 1
    assert primary["fallbacks_triggered"] == 1
    assert "余额不足" in primary["last_error"]
    assert fallback["successes"] == 1
    assert fallback["fallback_hits"] == 1


def test_chat_json_explicit_provider_does_not_fallback(monkeypatch):
    called_models: list[str] = []

    def fake_completion(client, **kwargs):
        called_models.append(kwargs["model"])
        raise RuntimeError("Error code: 403 - overdue balance")

    monkeypatch.setattr(llm, "_completion", fake_completion)
    with pytest.raises(llm.LlmError):
        llm.chat_json("sys", "user", provider="openai")

    assert called_models == ["model-primary"]


def test_chat_json_disabled_fallback_does_not_switch(monkeypatch):
    monkeypatch.setattr(settings, "llm_fallback_enabled", False)
    called_models: list[str] = []

    def fake_completion(client, **kwargs):
        called_models.append(kwargs["model"])
        raise RuntimeError("Error code: 429 - rate limit")

    monkeypatch.setattr(llm, "_completion", fake_completion)
    with pytest.raises(llm.LlmError):
        llm.chat_json("sys", "user")

    assert called_models == ["model-primary"]


def test_chat_json_length_error_does_not_fallback(monkeypatch):
    called_models: list[str] = []

    def fake_completion(client, **kwargs):
        called_models.append(kwargs["model"])
        return _fake_response('{"partial":', finish_reason="length")

    monkeypatch.setattr(llm, "_completion", fake_completion)
    with pytest.raises(llm.LlmLengthError):
        llm.chat_json("sys", "user")

    assert called_models == ["model-primary"]


def test_chat_json_empty_length_response_falls_back(monkeypatch):
    called_models: list[str] = []

    def fake_completion(client, **kwargs):
        model = kwargs["model"]
        called_models.append(model)
        if model == "model-primary":
            return _fake_response("", finish_reason="length")
        return _fake_response('{"recovered_from_empty": true}', finish_reason="stop")

    monkeypatch.setattr(llm, "_completion", fake_completion)
    result = llm.chat_json("sys", "user")

    assert result == {"recovered_from_empty": True}
    assert called_models == ["model-primary", "model-fallback"]
    stats = llm.get_llm_stats()["providers"]
    assert stats["openai:model-primary"]["fallbacks_triggered"] == 1
    assert stats["deepseek:model-fallback"]["fallback_hits"] == 1


def test_chat_json_async_falls_back(monkeypatch):
    called_models: list[str] = []

    async def fake_acompletion(client, **kwargs):
        model = kwargs["model"]
        called_models.append(model)
        if model == "model-primary":
            raise RuntimeError("Connection error.")
        return _fake_response('{"async_ok": true}')

    monkeypatch.setattr(llm, "_acompletion", fake_acompletion)
    result = asyncio.run(llm.chat_json_async("sys", "user"))

    assert result == {"async_ok": True}
    assert called_models == ["model-primary", "model-fallback"]


def test_chat_json_messages_falls_back(monkeypatch):
    called_models: list[str] = []

    def fake_completion(client, **kwargs):
        model = kwargs["model"]
        called_models.append(model)
        if model == "model-primary":
            raise RuntimeError("Request timed out")
        return _fake_response('{"reply": "ok"}')

    monkeypatch.setattr(llm, "_completion", fake_completion)
    result = llm.chat_json_messages([{"role": "user", "content": "hi"}])

    assert result == {"reply": "ok"}
    assert called_models == ["model-primary", "model-fallback"]


def test_llm_stats_endpoint_returns_expected_shape():
    client = TestClient(app)
    resp = client.get("/api/config/llm/stats")
    assert resp.status_code == 200
    data = resp.json()
    assert data["active_provider"] == "openai"
    assert data["fallback_enabled"] is True
    assert data["fallback_order"] == ["deepseek"]
    assert isinstance(data["providers"], dict)
