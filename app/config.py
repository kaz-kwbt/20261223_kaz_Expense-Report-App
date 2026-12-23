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
    "ledger_path": "",
    "ledger_sheet": "记账_日元",
    "default_debit_filter": "应收账款 天山アルテック",
    "reports_dir": "",
    "template_path": "",
    "screenshot_dir": "",
    "output_dir": "",
    "creator_name": "川端",
    "applicant_name": "冯熙",
    "department": "天山アルテック大阪事務所",
    "receipt_addressee": "天山アルテック株式会社",
    "web_excel_url": "",
    "google_calendar_url": "https://calendar.google.com/calendar/u/0/r",
    "google_calendar_ical_url": "",
    "onedrive_client_id": "",
    "onedrive_tenant_id": "common",
    "onedrive_ledger_path": "",
    "onedrive_reports_dir": "",
    "onedrive_screenshot_dir": "",
    "onedrive_output_dir": "",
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


def get_path_status(cfg: dict[str, Any]) -> dict[str, dict[str, Any]]:
    def _check(path_str: str, expect_dir: bool = False) -> dict[str, Any]:
        if not path_str:
            return {"configured": False, "exists": False, "path": ""}
        p = Path(path_str)
        exists = p.is_dir() if expect_dir else p.is_file()
        return {"configured": True, "exists": exists, "path": str(p)}

    return {
        "ledger_path": _check(cfg.get("ledger_path", ""), expect_dir=False),
        "reports_dir": _check(cfg.get("reports_dir", ""), expect_dir=True),
        "template_path": _check(cfg.get("template_path", ""), expect_dir=False),
        "screenshot_dir": _check(cfg.get("screenshot_dir", ""), expect_dir=True),
        "output_dir": _check(cfg.get("output_dir", ""), expect_dir=True),
    }
