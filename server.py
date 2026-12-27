"""Flask: принимает сигналы сайта, оформляет их через Pollinations и отправляет в Telegram."""

from __future__ import annotations

import json
import os
import re
from collections import OrderedDict
from pathlib import Path
from typing import Any

import requests
from dotenv import load_dotenv
from flask import Flask, abort, jsonify, request, send_from_directory
from openai import OpenAI

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")

TG_TOKEN = os.getenv("TG_TOKEN", "").strip()
TG_CHAT_ID = os.getenv("TG_CHAT_ID", "").strip()

app = Flask(__name__, static_folder=None)
app.config["MAX_CONTENT_LENGTH"] = 64 * 1024
PUBLIC_FILES = {
    "index.html", "styles.css", "app.js", "test_data.csv",
    "demo-data.csv", "uploaded-sample-original.csv",
}
NUMBER_RE = re.compile(r"(?<!\w)\d+(?:[.,]\d+)?(?!\w)")
TELEGRAM_LIMIT = 3900  # небольшой запас до лимита Telegram в 4096 символов.


@app.get("/")
def home():
    return send_from_directory(BASE_DIR, "index.html")


@app.get("/<path:filename>")
def frontend_file(filename: str):
    if filename not in PUBLIC_FILES:
        abort(404)
    return send_from_directory(BASE_DIR, filename)


@app.get("/health")
def health():
    return jsonify({"ok": True, "llm": "pollinations"})


def clean_text(value: Any, field: str, limit: int) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"В запросе некорректное поле «{field}».")
    value = value.strip()
    if len(value) > limit:
        raise ValueError(f"Поле «{field}» слишком длинное.")
    return value


def validate_payload(body: Any) -> dict[str, Any]:
    if not isinstance(body, dict):
        raise ValueError("Ожидается JSON с датой и массивом сигналов.")

    date = clean_text(body.get("date"), "date", 40)
    raw_signals = body.get("signals")
    if not isinstance(raw_signals, list) or len(raw_signals) > 60:
        raise ValueError("Поле signals должно быть массивом (не более 60 сигналов).")

    signals: list[dict[str, str]] = []
    for index, item in enumerate(raw_signals, start=1):
        if not isinstance(item, dict):
            raise ValueError(f"Сигнал №{index} имеет неверный формат.")
        level = clean_text(item.get("level"), "level", 10)
        if level not in {"bad", "info"}:
            raise ValueError(f"У сигнала №{index} неизвестный уровень.")
        signals.append({
            "level": level,
            "sku": clean_text(item.get("sku"), "sku", 100),
            "kind": clean_text(item.get("kind"), "kind", 120),
            "description": clean_text(item.get("description"), "description", 600),
            "action": clean_text(item.get("action"), "action", 600),
        })

    raw_good_products = body.get("good_products", [])
    if not isinstance(raw_good_products, list) or len(raw_good_products) > 60:
        raise ValueError("Поле good_products должно быть списком не более чем из 60 SKU.")
    good_products: list[str] = []
    for index, sku in enumerate(raw_good_products, start=1):
        good_products.append(clean_text(sku, f"good_products[{index}]", 100))

    # На всякий случай не выводим один SKU одновременно в проблемах и в зелёном списке.
    signalled_skus = {signal["sku"] for signal in signals}
    good_products = list(dict.fromkeys(sku for sku in good_products if sku not in signalled_skus))
    return {"date": date, "signals": signals, "good_products": good_products}


def numbers_in(text: str) -> set[str]:
    """Возвращает нормализованные числа, встречающиеся в исходных фактах или ответе AI."""
    result: set[str] = set()
    for token in NUMBER_RE.findall(text):
        try:
            number = float(token.replace(",", "."))
        except ValueError:
            continue
        result.add(str(int(number)) if number.is_integer() else format(number, ".12g"))
    return result


def _short_description(signal: dict[str, str]) -> str:
    """Сжимает исходное описание, не добавляя новых показателей."""
    kind = signal["kind"].lower()
    description = signal["description"].strip().rstrip(".")

    if "доля рекламы" in kind:
        match = re.search(r"Реклама\s*[—-]\s*(.+?)\s+от выручки", description, re.IGNORECASE)
        if match:
            return f"Реклама — {match.group(1)} от выручки"
    elif "остат" in kind:
        match = re.search(r"хватит примерно на\s+(.+?)\s+дн", description, re.IGNORECASE)
        if match:
            return f"Запаса хватит примерно на {match.group(1)} дня"
    elif "заказ" in kind:
        match = re.search(r"снизились на\s+(.+?)\s+относительно\s+(.+)$", description, re.IGNORECASE)
        if match:
            return f"Заказы упали на {match.group(1)} относительно {match.group(2)}"
    elif "реклама растёт" in kind or "реклама растет" in kind:
        date_match = re.search(r"относительно\s+(.+)$", description, re.IGNORECASE)
        suffix = f" относительно {date_match.group(1)}" if date_match else ""
        return f"Расходы на рекламу выросли, а выручка снизилась{suffix}"

    return description


def _short_action(signal: dict[str, str]) -> str:
    """Короткие варианты исходных рекомендаций системы."""
    kind = signal["kind"].lower()
    if "доля рекламы" in kind:
        return "Проверьте поисковые запросы и снизьте ставки по неэффективным кампаниям."
    if "остат" in kind:
        return "Проверьте складской остаток и запланируйте пополнение."
    if "заказ" in kind:
        return "Проверьте цену, карточку товара, наличие и трафик."
    if "реклама растёт" in kind or "реклама растет" in kind:
        return "Проверьте кампании и отключите неэффективные запросы."
    return signal["action"].strip()


def _group_signals_by_sku(signals: list[dict[str, str]]) -> list[dict[str, Any]]:
    grouped: OrderedDict[str, dict[str, Any]] = OrderedDict()
    for signal in signals:
        sku = signal["sku"]
        if sku not in grouped:
            grouped[sku] = {"sku": sku, "signals": [], "level": "info"}
        group = grouped[sku]
        if signal["level"] == "bad":
            group["level"] = "bad"
        # Не дублируем одинаковый тип сигнала для одного товара.
        if not any(existing["kind"] == signal["kind"] for existing in group["signals"]):
            group["signals"].append(signal)
    return list(grouped.values())


def _format_fallback_product(group: dict[str, Any]) -> str:
    signals = group["signals"]
    kinds = list(dict.fromkeys(signal["kind"] for signal in signals))
    descriptions = list(dict.fromkeys(_short_description(signal) for signal in signals))
    actions = list(dict.fromkeys(_short_action(signal) for signal in signals))
    heading = f"{group['sku']} — {'; '.join(kinds)}"
    details = "; ".join(part for part in descriptions if part)
    recommendations = " ".join(actions)
    body = ". ".join(part for part in (details, recommendations) if part)
    if body and not body.endswith(('.', '!', '?')):
        body += "."
    return f"{heading}\n{body}" if body else heading


def fallback_message(data: dict[str, Any]) -> str:
    """Краткая сводка без AI: SKU сгруппированы, исходные факты не повторяются."""
    lines = [f"Утренняя сводка · {data['date']}"]
    groups = _group_signals_by_sku(data["signals"])
    problems = [group for group in groups if group["level"] == "bad"]
    attention = [group for group in groups if group["level"] == "info"]

    if problems:
        lines.extend(["", "ПРОБЛЕМЫ"])
        for group in problems:
            lines.extend(["", _format_fallback_product(group)])

    if attention:
        lines.extend(["", "ВНИМАНИЕ"])
        for group in attention:
            lines.extend(["", _format_fallback_product(group)])

    if data["good_products"]:
        lines.extend(["", "БЕЗ СИГНАЛОВ", ", ".join(data["good_products"])])

    if not data["signals"] and not data["good_products"]:
        lines.extend(["", "Сигналов внимания не обнаружено."])
    elif not data["signals"]:
        lines.extend(["", "Проблем по заданным правилам не обнаружено."])

    return "\n".join(lines).strip()


def create_ai_summary(data: dict[str, Any]) -> tuple[str, bool]:
    """Запрашивает краткую сводку у Groq через OpenAI-совместимый Chat Completions API."""
    prompt_file = BASE_DIR / "PROMPT.md"
    if not prompt_file.is_file():
        raise RuntimeError("Не найден PROMPT.md рядом с server.py.")

    try:
        client = OpenAI(
            api_key=os.getenv("GROQ_API_KEY", ""),
            base_url="https://api.groq.com/openai/v1"
        )
        response = client.chat.completions.create(
            model="openai/gpt-oss-120b",
            messages=[
                {"role": "system", "content": prompt_file.read_text(encoding="utf-8")},
                {"role": "user", "content": json.dumps(data, ensure_ascii=False)},
            ],
            max_tokens=1200,
            temperature=0.4,
        )
        message = (response.choices[0].message.content or "").strip()
    except Exception as exc:
        raise RuntimeError(
            f"Groq не ответил ({type(exc).__name__}). Проверьте интернет и доступность API."
        ) from exc

    app.logger.warning("Groq raw response: %s", message[:500])
    if not message:
        app.logger.warning("Groq returned an empty summary; using local fallback.")
        return fallback_message(data), False

    return message, True

def split_for_telegram(message: str) -> list[str]:
    chunks: list[str] = []
    current = ""
    for line in message.splitlines():
        candidate = f"{current}\n{line}" if current else line
        if len(candidate) <= TELEGRAM_LIMIT:
            current = candidate
            continue
        if current:
            chunks.append(current)
        while len(line) > TELEGRAM_LIMIT:
            chunks.append(line[:TELEGRAM_LIMIT])
            line = line[TELEGRAM_LIMIT:]
        current = line
    if current:
        chunks.append(current)
    return chunks or ["Сводка готова."]


def send_to_telegram(message: str) -> None:
    if not TG_TOKEN or not TG_CHAT_ID:
        raise RuntimeError("Проверьте TG_TOKEN и TG_CHAT_ID в .env.")

    url = f"https://api.telegram.org/bot{TG_TOKEN}/sendMessage"
    for part in split_for_telegram(message):
        try:
            response = requests.post(
                url,
                json={"chat_id": TG_CHAT_ID, "text": part, "disable_web_page_preview": True},
                timeout=20,
            )
            result = response.json()
        except (requests.RequestException, ValueError) as exc:
            raise RuntimeError("Не удалось связаться с Telegram Bot API.") from exc
        if response.status_code >= 400 or not result.get("ok"):
            raise RuntimeError("Telegram не принял сообщение. Проверьте токен, chat_id и права бота.")


@app.post("/send-summary")
def send_summary():
    try:
        data = validate_payload(request.get_json(silent=True))
        if not TG_TOKEN or not TG_CHAT_ID:
            raise RuntimeError("Проверьте TG_TOKEN и TG_CHAT_ID в .env.")

        if data["signals"]:
            message, ai_used = create_ai_summary(data)
        else:
            message, ai_used = fallback_message(data), False

        send_to_telegram(message)
        return jsonify({"ok": True, "sent": True, "ai_used": ai_used})
    except ValueError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 400
    except RuntimeError as exc:
        app.logger.warning("Summary delivery failed: %s", exc)
        return jsonify({"ok": False, "error": str(exc)}), 502
    except Exception as exc:  # Не отдаём клиенту подробности SDK и секреты.
        app.logger.error("Summary failed (%s).", type(exc).__name__)
        return jsonify({"ok": False, "error": "Внутренняя ошибка при подготовке или отправке сводки."}), 500


if __name__ == "__main__":
    app.run(
        host=os.getenv("HOST", "127.0.0.1"),
        port=int(os.getenv("PORT", "5000")),
        debug=False,
    )
