from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app.calendar_ics import fetch_calendar_events
from app.config import DATA_DIR, DEFAULT_OUTPUT_DIR, load_config, save_config
from app.exporter import _parse_date, build_output_filename, export_expense_report
from app.ledger import (
    extract_last_expense_date_from_bytes,
    read_ledger_bytes,
)
from app import onedrive
from app.receipts import (
    find_cached_cloud_receipts,
    list_uploaded_receipts,
    re_auto_trim_receipt,
    resolve_receipt_path,
    restore_original_receipt,
    save_cropped_image,
    save_data_url_image,
    save_uploaded_receipt,
)
from app.rules import (
    add_keyword_rule,
    delete_keyword_rule,
    delete_learned_rule,
    learn_rule,
    load_rules,
)
from app.validator import validate_expense_report
from app.version import APP_VERSION

STATIC_DIR = Path(__file__).resolve().parent / "static"

app = FastAPI(title="Expense Report App", version=APP_VERSION)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


class ConfigUpdate(BaseModel):
    onedrive_client_id: str | None = None
    onedrive_tenant_id: str | None = None
    onedrive_ledger_path: str | None = None
    ledger_sheet: str | None = None
    default_debit_filter: str | None = None
    onedrive_reports_dir: str | None = None
    onedrive_screenshot_dir: str | None = None
    onedrive_output_dir: str | None = None
    creator_name: str | None = None
    applicant_name: str | None = None
    department: str | None = None
    receipt_addressee: str | None = None
    web_excel_url: str | None = None
    google_calendar_url: str | None = None
    google_calendar_ical_url: str | None = None


class LedgerLoadRequest(BaseModel):
    ledger_path: str | None = None
    sheet_name: str | None = None
    debit_filter: str | None = None
    start_date: str | None = None
    end_date: str | None = None


class KeywordRuleRequest(BaseModel):
    keywords: list[str]
    category: str


class OneDriveImportImageRequest(BaseModel):
    remote_path: str
    filename: str = ""
    modified_at: str = ""


class DraftSaveRequest(BaseModel):
    draft: dict[str, Any]


SESSIONS_DIR = DATA_DIR / "sessions"
DRAFT_PATH = SESSIONS_DIR / "latest_draft.json"


class LearnRuleRequest(BaseModel):
    location: str = ""
    summary: str = ""
    category: str
    payee: str
    remarks: str = ""
    receipt_type: str = "paper"
    has_receipt: str = "有"
    match_mode: str = "exact"


class PasteImageRequest(BaseModel):
    data_url: str
    filename: str = "pasted.png"


class CropImageRequest(BaseModel):
    image_id: str
    crop_x: float
    crop_y: float
    crop_w: float
    crop_h: float
    normalized: bool = True


class ImageActionRequest(BaseModel):
    image_id: str
    tolerance: int = 20


class ValidateRequest(BaseModel):
    items: list[dict[str, Any]] = Field(default_factory=list)
    receipt_links: list[dict[str, Any]] = Field(default_factory=list)


class ExportRequest(BaseModel):
    items: list[dict[str, Any]] = Field(default_factory=list)
    receipt_links: list[dict[str, Any]] = Field(default_factory=list)
    creator_name: str | None = None
    applicant_name: str | None = None
    department: str | None = None
    application_date: str | None = None
    creation_date: str | None = None
    upload_to_onedrive: bool = True
    onedrive_output_dir: str | None = None


@app.get("/")
def serve_index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/meta")
def get_meta() -> dict[str, Any]:
    cfg = load_config()
    od_status = onedrive.get_auth_status(
        cfg.get("onedrive_client_id", ""),
        cfg.get("onedrive_tenant_id", "common"),
    )
    return {
        "version": APP_VERSION,
        "config": cfg,
        "onedrive_status": od_status,
        "default_output_dir": str(DEFAULT_OUTPUT_DIR),
    }


@app.put("/api/config")
def update_config(payload: ConfigUpdate) -> dict[str, Any]:
    cfg = save_config(payload.model_dump(exclude_none=True))
    od_status = onedrive.get_auth_status(
        cfg.get("onedrive_client_id", ""),
        cfg.get("onedrive_tenant_id", "common"),
    )
    return {
        "config": cfg,
        "onedrive_status": od_status,
    }


@app.post("/api/ledger/load")
def load_ledger_endpoint(req: LedgerLoadRequest) -> dict[str, Any]:
    cfg = load_config()
    sheet_name = (req.sheet_name or cfg.get("ledger_sheet", "记账_日元")).strip()
    debit_filter = (
        req.debit_filter
        if req.debit_filter is not None
        else cfg.get("default_debit_filter", "应收账款 天山アルテック")
    )

    remote_path = (req.ledger_path or cfg.get("onedrive_ledger_path", "")).strip()
    if not remote_path:
        raise HTTPException(
            status_code=400,
            detail="OneDrive 上の仕訳帳パスが設定されていません。「📂 OneDrive から選択」または設定画面で指定してください。",
        )
    try:
        raw_bytes = onedrive.download_file_bytes(
            cfg.get("onedrive_client_id", ""),
            cfg.get("onedrive_tenant_id", "common"),
            remote_path,
        )
        return read_ledger_bytes(
            raw_bytes=raw_bytes,
            source_label=f"OneDrive:/{remote_path}",
            sheet_name=sheet_name,
            debit_filter=debit_filter,
            start_date=req.start_date,
            end_date=req.end_date,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"OneDrive からの読み込みに失敗しました: {exc}") from exc


@app.post("/api/ledger/upload")
async def upload_ledger_endpoint(
    file: UploadFile = File(...),
    sheet_name: str = Form(default="记账_日元"),
    debit_filter: str = Form(default="应收账款 天山アルテック"),
    start_date: str | None = Form(default=None),
    end_date: str | None = Form(default=None),
) -> dict[str, Any]:
    raw_bytes = await file.read()
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="空のファイルです")
    try:
        return read_ledger_bytes(
            raw_bytes=raw_bytes,
            source_label=f"アップロード: {file.filename or 'ledger.xlsx'}",
            sheet_name=sheet_name.strip() or "记账_日元",
            debit_filter=debit_filter.strip(),
            start_date=start_date or None,
            end_date=end_date or None,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Excel ファイルの読み込みに失敗しました: {exc}") from exc


# ---------- Google Calendar Private iCal (.ics) ----------
@app.get("/api/calendar/events")
def get_calendar_events_endpoint(
    start_date: str = Query(...),
    end_date: str = Query(...),
    refresh: bool = Query(default=False),
) -> dict[str, Any]:
    cfg = load_config()
    ical_url = cfg.get("google_calendar_ical_url", "")
    if not ical_url:
        return {"configured": False, "events_by_date": {}, "total_events": 0}
    try:
        return fetch_calendar_events(ical_url, start_date, end_date, force_refresh=refresh)
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Google カレンダー iCal の取得に失敗しました: {exc}",
        ) from exc


# ---------- Microsoft Graph API (OneDrive Cloud Direct) ----------
@app.get("/api/onedrive/status")
def onedrive_status_endpoint() -> dict[str, Any]:
    cfg = load_config()
    return onedrive.get_auth_status(
        cfg.get("onedrive_client_id", ""),
        cfg.get("onedrive_tenant_id", "common"),
    )


@app.post("/api/onedrive/login/start")
def onedrive_login_start_endpoint() -> dict[str, Any]:
    cfg = load_config()
    try:
        return onedrive.start_device_login(
            cfg.get("onedrive_client_id", ""),
            cfg.get("onedrive_tenant_id", "common"),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/onedrive/logout")
def onedrive_logout_endpoint() -> dict[str, Any]:
    onedrive.sign_out()
    return {"signed_in": False}


@app.get("/api/onedrive/browse")
def onedrive_browse_endpoint(path: str = Query(default="")) -> dict[str, Any]:
    cfg = load_config()
    try:
        return onedrive.list_children(
            cfg.get("onedrive_client_id", ""),
            cfg.get("onedrive_tenant_id", "common"),
            path,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"OneDrive フォルダ参照に失敗しました: {exc}") from exc


@app.get("/api/onedrive/reports/previous")
def onedrive_previous_reports_endpoint(remote_dir: str | None = Query(default=None)) -> dict[str, Any]:
    import re
    from datetime import date, timedelta

    cfg = load_config()
    folder = (remote_dir if remote_dir is not None else cfg.get("onedrive_reports_dir", "")).strip()
    if not folder:
        return {"found": False, "reports_dir": ""}
    try:
        listing = onedrive.list_children(
            cfg.get("onedrive_client_id", ""),
            cfg.get("onedrive_tenant_id", "common"),
            folder,
        )
        candidates = [
            e
            for e in listing["entries"]
            if not e["is_folder"]
            and e["name"].lower().endswith(".xlsx")
            and not e["name"].startswith("~$")
            and ("精算" in e["name"] or "expense" in e["name"].lower())
        ]
        if not candidates:
            return {"found": False, "reports_dir": folder}

        def _sort_key(e: dict[str, Any]) -> tuple[str, str]:
            m = re.match(r"^(\d{8})", e["name"])
            return (m.group(1) if m else "00000000", e.get("last_modified", ""))

        candidates.sort(key=_sort_key, reverse=True)
        latest = candidates[0]
        raw = onedrive.download_file_bytes(
            cfg.get("onedrive_client_id", ""),
            cfg.get("onedrive_tenant_id", "common"),
            latest["path"],
        )
        max_date = extract_last_expense_date_from_bytes(raw)
        return {
            "found": True,
            "source": "onedrive",
            "latest_report_path": latest["path"],
            "latest_report_name": latest["name"],
            "last_expense_date": max_date.isoformat() if max_date else None,
            "suggested_start_date": (max_date + timedelta(days=1)).isoformat() if max_date else None,
            "suggested_end_date": date.today().isoformat(),
        }
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"OneDrive 前回精算書の確認に失敗しました: {exc}") from exc


@app.get("/api/onedrive/screenshots")
def onedrive_screenshots_endpoint(remote_dir: str | None = Query(default=None)) -> dict[str, Any]:
    cfg = load_config()
    folder = (remote_dir if remote_dir is not None else cfg.get("onedrive_screenshot_dir", "")).strip()
    if not folder:
        return {"configured": False, "folder": "", "folder_web_url": "", "images": []}
    try:
        res = onedrive.list_cloud_screenshots(
            cfg.get("onedrive_client_id", ""),
            cfg.get("onedrive_tenant_id", "common"),
            folder,
        )
        return {
            "configured": True,
            "folder": res["folder"],
            "folder_web_url": res["folder_web_url"],
            "images": res["images"],
        }
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"OneDrive 証憑一覧の取得に失敗しました: {exc}") from exc


@app.post("/api/onedrive/screenshots/import")
def onedrive_import_screenshot_endpoint(req: OneDriveImportImageRequest) -> dict[str, Any]:
    cfg = load_config()
    fname = req.filename or Path(req.remote_path).name
    is_pdf = fname.lower().endswith(".pdf")
    cache_key = f"{req.remote_path}::{req.modified_at}" if req.modified_at else ""

    if cache_key:
        cached = find_cached_cloud_receipts(cache_key, fname, is_pdf=is_pdf)
        if cached:
            return {**cached[0], "items": cached, "cached": True}

    try:
        raw = onedrive.download_file_bytes(
            cfg.get("onedrive_client_id", ""),
            cfg.get("onedrive_tenant_id", "common"),
            req.remote_path,
        )
        items = save_uploaded_receipt(fname, raw, cache_key=cache_key)
        return {**items[0], "items": items, "cached": False}
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"OneDrive 証憑の取り込みに失敗しました: {exc}") from exc


# ---------- Work-in-Progress Draft Save / Restore ----------
@app.get("/api/draft")
def get_draft_endpoint() -> dict[str, Any]:
    if not DRAFT_PATH.exists():
        return {"exists": False, "saved_at": "", "draft": None}
    try:
        payload = json.loads(DRAFT_PATH.read_text(encoding="utf-8"))
        return {
            "exists": True,
            "saved_at": payload.get("saved_at", ""),
            "draft": payload.get("draft"),
        }
    except Exception:
        return {"exists": False, "saved_at": "", "draft": None}


@app.put("/api/draft")
def save_draft_endpoint(req: DraftSaveRequest) -> dict[str, Any]:
    SESSIONS_DIR.mkdir(parents=True, exist_ok=True)
    saved_at = datetime.now().isoformat(timespec="seconds")
    payload = {"saved_at": saved_at, "draft": req.draft}
    DRAFT_PATH.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return {"saved": True, "saved_at": saved_at}


@app.delete("/api/draft")
def delete_draft_endpoint() -> dict[str, Any]:
    if DRAFT_PATH.exists():
        DRAFT_PATH.unlink()
    return {"deleted": True}


@app.get("/api/rules")
def get_rules_endpoint() -> dict[str, Any]:
    return load_rules()


@app.post("/api/rules/learn")
def learn_rule_endpoint(req: LearnRuleRequest) -> dict[str, Any]:
    updated = learn_rule(
        location=req.location,
        summary=req.summary,
        category=req.category,
        payee=req.payee,
        remarks=req.remarks,
        receipt_type=req.receipt_type,
        has_receipt=req.has_receipt,
        match_mode=req.match_mode,
    )
    return {
        "learned_count": len(updated.get("learned_rules", [])) + len(updated.get("keyword_rules", [])),
        "rules": updated,
    }


@app.delete("/api/rules/learned/{rule_id}")
def delete_learned_rule_endpoint(rule_id: str) -> dict[str, Any]:
    updated = delete_learned_rule(rule_id)
    return {
        "learned_count": len(updated.get("learned_rules", [])) + len(updated.get("keyword_rules", [])),
        "rules": updated,
    }


@app.post("/api/rules/keyword")
def add_keyword_rule_endpoint(req: KeywordRuleRequest) -> dict[str, Any]:
    updated = add_keyword_rule(req.keywords, req.category)
    return {
        "learned_count": len(updated.get("learned_rules", [])) + len(updated.get("keyword_rules", [])),
        "rules": updated,
    }


@app.delete("/api/rules/keyword/{rule_id}")
def delete_keyword_rule_endpoint(rule_id: str) -> dict[str, Any]:
    updated = delete_keyword_rule(rule_id)
    return {
        "learned_count": len(updated.get("learned_rules", [])) + len(updated.get("keyword_rules", [])),
        "rules": updated,
    }


@app.get("/api/receipts/list")
def list_receipts_endpoint() -> dict[str, Any]:
    return {
        "uploaded_images": list_uploaded_receipts(),
    }


@app.get("/api/receipts/image")
def get_receipt_image(source: str = Query(...), name: str = Query(...)) -> FileResponse:
    try:
        path = resolve_receipt_path(source, name, "")
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return FileResponse(path)


@app.post("/api/receipts/upload")
async def upload_receipt_endpoint(file: UploadFile = File(...)) -> dict[str, Any]:
    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="空のファイルです")
    try:
        items = save_uploaded_receipt(file.filename or "receipt.png", content)
        return {**items[0], "items": items}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"証憑ファイルの保存に失敗しました: {exc}") from exc


@app.post("/api/receipts/paste")
def paste_receipt_endpoint(req: PasteImageRequest) -> dict[str, Any]:
    try:
        return save_data_url_image(req.data_url, req.filename)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"貼り付け画像の保存に失敗しました: {exc}") from exc


@app.post("/api/receipts/crop")
def crop_receipt_endpoint(req: CropImageRequest) -> dict[str, Any]:
    try:
        return save_cropped_image(
            source_image_id=req.image_id,
            screenshot_dir="",
            crop_x=req.crop_x,
            crop_y=req.crop_y,
            crop_w=req.crop_w,
            crop_h=req.crop_h,
            normalized=req.normalized,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"トリミングに失敗しました: {exc}") from exc


@app.post("/api/receipts/restore-original")
def restore_original_endpoint(req: ImageActionRequest) -> dict[str, Any]:
    try:
        return restore_original_receipt(req.image_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"全体への復元に失敗しました: {exc}") from exc


@app.post("/api/receipts/auto-trim")
def auto_trim_endpoint(req: ImageActionRequest) -> dict[str, Any]:
    try:
        return re_auto_trim_receipt(req.image_id, tolerance=req.tolerance)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"自動トリミングに失敗しました: {exc}") from exc


@app.post("/api/validate")
def validate_endpoint(req: ValidateRequest) -> dict[str, Any]:
    cfg = load_config()
    return validate_expense_report(
        items=req.items,
        receipt_links=req.receipt_links,
        receipt_addressee=cfg.get("receipt_addressee", "天山アルテック株式会社"),
    )


def _find_latest_onedrive_template(cfg: dict[str, Any]) -> tuple[bytes | None, str]:
    """Download the latest previous report from OneDrive (read-only) to reuse exact company formatting."""
    import re

    folder = (cfg.get("onedrive_reports_dir") or "").strip()
    client_id = (cfg.get("onedrive_client_id") or "").strip()
    tenant_id = cfg.get("onedrive_tenant_id", "common")
    if not folder or not client_id:
        return None, ""
    if not onedrive.acquire_access_token_silent(client_id, tenant_id):
        return None, ""
    try:
        listing = onedrive.list_children(client_id, tenant_id, folder)
        candidates = [
            e
            for e in listing["entries"]
            if not e["is_folder"]
            and e["name"].lower().endswith(".xlsx")
            and not e["name"].startswith("~$")
            and ("精算" in e["name"] or "expense" in e["name"].lower())
        ]
        if not candidates:
            return None, ""
        candidates.sort(
            key=lambda e: (
                re.match(r"^(\d{8})", e["name"]).group(1) if re.match(r"^(\d{8})", e["name"]) else "00000000",
                e.get("last_modified", ""),
            ),
            reverse=True,
        )
        latest = candidates[0]
        raw = onedrive.download_file_bytes(client_id, tenant_id, latest["path"])
        return raw, f"OneDrive:/{latest['path']}"
    except Exception:
        return None, ""


@app.post("/api/export")
def export_endpoint(req: ExportRequest) -> dict[str, Any]:
    from datetime import date

    cfg = load_config()
    if not req.items:
        raise HTTPException(status_code=400, detail="出力対象の明細が 0 件です")

    tpl_bytes, tpl_label = _find_latest_onedrive_template(cfg)
    creator = req.creator_name or cfg.get("creator_name", "川端")
    create_date = _parse_date(req.creation_date) or date.today()
    base_filename = build_output_filename(creator, create_date)

    od_client_id = (cfg.get("onedrive_client_id") or "").strip()
    od_tenant_id = cfg.get("onedrive_tenant_id", "common")
    od_folder = (
        req.onedrive_output_dir
        or cfg.get("onedrive_output_dir")
        or cfg.get("onedrive_reports_dir")
        or ""
    ).strip()
    od_signed_in = bool(
        req.upload_to_onedrive
        and od_client_id
        and onedrive.acquire_access_token_silent(od_client_id, od_tenant_id)
    )

    # Check the ACTUAL OneDrive destination folder (not stale local staging files!)
    chosen_filename = base_filename
    renamed_for_od = False
    if od_signed_in:
        chosen_filename, renamed_for_od = onedrive.resolve_non_overwriting_filename(
            od_client_id,
            od_tenant_id,
            od_folder,
            base_filename,
        )

    try:
        result = export_expense_report(
            items=req.items,
            receipt_links=req.receipt_links,
            creator_name=creator,
            applicant_name=req.applicant_name or cfg.get("applicant_name", "冯熙"),
            department=req.department or cfg.get("department", "天山アルテック大阪事務所"),
            application_date=req.application_date,
            creation_date=req.creation_date,
            template_bytes=tpl_bytes,
            template_label=tpl_label,
            screenshot_dir="",
            output_dir="",
            target_filename=chosen_filename,
            overwrite_local_staging=True,
        )
        result["renamed_to_avoid_overwrite"] = renamed_for_od

        if od_signed_in:
            out_bytes = Path(result["output_path"]).read_bytes()
            od_res = onedrive.upload_file_bytes(
                od_client_id,
                od_tenant_id,
                od_folder,
                chosen_filename,
                out_bytes,
            )
            result["onedrive_upload"] = od_res
            actual_name = od_res.get("name", chosen_filename)
            result["filename"] = actual_name
            result["renamed_to_avoid_overwrite"] = actual_name != base_filename
        return result
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Excel 出力に失敗しました: {exc}") from exc


@app.get("/api/export/download")
def download_exported_file(path: str = Query(...)) -> FileResponse:
    target = Path(path).resolve()
    if not target.is_file() or target.suffix.lower() != ".xlsx":
        raise HTTPException(status_code=404, detail="出力ファイルが見つかりません")
    return FileResponse(
        target,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        filename=target.name,
    )
