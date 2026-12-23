from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from app.version import BASE_DIR

CONFIG_PATH = BASE_DIR / "config.json"
DATA_DIR = BASE_DIR / "data"
UPLOADS_DIR = DATA_DIR / "uploads"
DEFAULT_OUTPUT_DIR = BASE_DIR / "output"

DEFAULT_CONFIG: dict[str, Any] = {
    "onedrive_client_id": "",
    "onedrive_tenant_id": "common",
    "onedrive_ledger_path": "",
    "ledger_sheet": "记账_日元",
    "default_debit_filter": "应收账款 天山アルテック",
    "onedrive_reports_dir": "",
    "onedrive_screenshot_dir": "",
    "onedrive_output_dir": "",
    "creator_name": "川端",
    "applicant_name": "冯熙",
    "department": "天山アルテック大阪事務所",
    "receipt_addressee": "天山アルテック株式会社",
    "web_excel_url": "",
    "google_calendar_url": "https://calendar.google.com/calendar/u/0/r",
    "google_calendar_ical_url": "",
}


def load_config() -> dict[str, Any]:
    cfg = dict(DEFAULT_CONFIG)
    if CONFIG_PATH.exists():
        try:
            raw = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                cfg.update({k: v for k, v in raw.items() if k in DEFAULT_CONFIG})
        except Exception:
            pass
    return cfg


def save_config(updates: dict[str, Any]) -> dict[str, Any]:
    cfg = load_config()
    for key in DEFAULT_CONFIG:
        if key in updates and updates[key] is not None:
            cfg[key] = str(updates[key]).strip() if isinstance(updates[key], str) else updates[key]
    CONFIG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return cfg
