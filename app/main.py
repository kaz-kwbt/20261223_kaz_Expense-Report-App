from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app.calendar_ics import fetch_calendar_events
from app.config import DEFAULT_OUTPUT_DIR, get_path_status, load_config, save_config
from app.exporter import export_expense_report
from app.ledger import (
    extract_last_expense_date_from_bytes,
    inspect_previous_reports,
    read_ledger,
    read_ledger_bytes,
)
from app import onedrive
from app.receipts import (
    list_folder_screenshots,
    list_uploaded_receipts,
    resolve_receipt_path,
    save_cropped_image,
    save_data_url_image,
    save_uploaded_image,
)
from app.rules import delete_learned_rule, learn_rule, load_rules
from app.validator import validate_expense_report
from app.version import APP_VERSION

STATIC_DIR = Path(__file__).resolve().parent / "static"

app = FastAPI(title="Expense Report App", version=APP_VERSION)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


class ConfigUpdate(BaseModel):
    ledger_path: str | None = None
    ledger_sheet: str | None = None
    default_debit_filter: str | None = None
    reports_dir: str | None = None
    template_path: str | None = None
    screenshot_dir: str | None = None
    output_dir: str | None = None
    creator_name: str | None = None
    applicant_name: str | None = None
    department: str | None = None
    receipt_addressee: str | None = None
    web_excel_url: str | None = None
    google_calendar_url: str | None = None
    google_calendar_ical_url: str | None = None
    onedrive_client_id: str | None = None
    onedrive_tenant_id: str | None = None
    onedrive_ledger_path: str | None = None
    onedrive_reports_dir: str | None = None
    onedrive_screenshot_dir: str | None = None
    onedrive_output_dir: str | None = None


class LedgerLoadRequest(BaseModel):
    ledger_path: str | None = None
    sheet_name: str | None = None
    debit_filter: str | None = None
    start_date: str | None = None
    end_date: str | None = None
    source: str = "local"  # "local" or "onedrive"


class OneDriveImportImageRequest(BaseModel):
    remote_path: str
    filename: str = ""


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
    template_path: str | None = None
    output_dir: str | None = None
    upload_to_onedrive: bool = False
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
        "path_status": get_path_status(cfg),
        "onedrive_status": od_status,
        "default_output_dir": str(DEFAULT_OUTPUT_DIR),
    }


@app.put("/api/config")
def update_config(payload: ConfigUpdate) -> dict[str, Any]:
    cfg = save_config(payload.model_dump(exclude_none=True))
    return {
        "config": cfg,
        "path_status": get_path_status(cfg),
    }


@app.get("/api/reports/previous")
def get_previous_reports(reports_dir: str | None = Query(default=None)) -> dict[str, Any]:
    cfg = load_config()
    target_dir = reports_dir if reports_dir is not None else cfg.get("reports_dir", "")
    return inspect_previous_reports(target_dir)


@app.post("/api/ledger/load")
def load_ledger_endpoint(req: LedgerLoadRequest) -> dict[str, Any]:
    cfg = load_config()
    sheet_name = (req.sheet_name or cfg.get("ledger_sheet", "记账_日元")).strip()
    debit_filter = (
        req.debit_filter
        if req.debit_filter is not None
        else cfg.get("default_debit_filter", "应收账款 天山アルテック")
    )

    if req.source == "onedrive":
        remote_path = (req.ledger_path or cfg.get("onedrive_ledger_path", "")).strip()
        if not remote_path:
            raise HTTPException(
                status_code=400,
                detail="OneDrive クラウド上の仕訳帳パスが設定されていません。「参照」から選択するか設定画面で入力してください。",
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

    ledger_path = (req.ledger_path or cfg.get("ledger_path", "")).strip()
    if not ledger_path:
        raise HTTPException(
            status_code=400,
            detail="仕訳帳 Excel のパスが設定されていません。設定画面または入力欄で指定してください。",
        )
    try:
        return read_ledger(
            ledger_path=ledger_path,
            sheet_name=sheet_name,
            debit_filter=debit_filter,
            start_date=req.start_date,
            end_date=req.end_date,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"仕訳帳の読み込みに失敗しました: {exc}") from exc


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
        return {"configured": False, "folder": "", "images": []}
    try:
        images = onedrive.list_cloud_screenshots(
            cfg.get("onedrive_client_id", ""),
            cfg.get("onedrive_tenant_id", "common"),
            folder,
        )
        return {"configured": True, "folder": folder, "images": images}
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"OneDrive スクショ一覧の取得に失敗しました: {exc}") from exc


@app.post("/api/onedrive/screenshots/import")
def onedrive_import_screenshot_endpoint(req: OneDriveImportImageRequest) -> dict[str, Any]:
    cfg = load_config()
    try:
        raw = onedrive.download_file_bytes(
            cfg.get("onedrive_client_id", ""),
            cfg.get("onedrive_tenant_id", "common"),
            req.remote_path,
        )
        fname = req.filename or Path(req.remote_path).name
        return save_uploaded_image(fname, raw)
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"OneDrive 画像の取り込みに失敗しました: {exc}") from exc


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
    return {"learned_count": len(updated.get("learned_rules", [])), "rules": updated}


@app.delete("/api/rules/learned/{rule_id}")
def delete_learned_rule_endpoint(rule_id: str) -> dict[str, Any]:
    updated = delete_learned_rule(rule_id)
    return {"learned_count": len(updated.get("learned_rules", [])), "rules": updated}


@app.get("/api/receipts/list")
def list_receipts_endpoint(screenshot_dir: str | None = Query(default=None)) -> dict[str, Any]:
    cfg = load_config()
    folder = screenshot_dir if screenshot_dir is not None else cfg.get("screenshot_dir", "")
    return {
        "screenshot_dir": folder,
        "folder_exists": bool(folder and Path(folder).is_dir()),
        "folder_images": list_folder_screenshots(folder),
        "uploaded_images": list_uploaded_receipts(),
    }


@app.get("/api/receipts/image")
def get_receipt_image(source: str = Query(...), name: str = Query(...)) -> FileResponse:
    cfg = load_config()
    try:
        path = resolve_receipt_path(source, name, cfg.get("screenshot_dir", ""))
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
        return save_uploaded_image(file.filename or "receipt.png", content)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"画像の保存に失敗しました: {exc}") from exc


@app.post("/api/receipts/paste")
def paste_receipt_endpoint(req: PasteImageRequest) -> dict[str, Any]:
    try:
        return save_data_url_image(req.data_url, req.filename)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"貼り付け画像の保存に失敗しました: {exc}") from exc


@app.post("/api/receipts/crop")
def crop_receipt_endpoint(req: CropImageRequest) -> dict[str, Any]:
    cfg = load_config()
    try:
        return save_cropped_image(
            source_image_id=req.image_id,
            screenshot_dir=cfg.get("screenshot_dir", ""),
            crop_x=req.crop_x,
            crop_y=req.crop_y,
            crop_w=req.crop_w,
            crop_h=req.crop_h,
            normalized=req.normalized,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"トリミングに失敗しました: {exc}") from exc


@app.post("/api/validate")
def validate_endpoint(req: ValidateRequest) -> dict[str, Any]:
    cfg = load_config()
    return validate_expense_report(
        items=req.items,
        receipt_links=req.receipt_links,
        receipt_addressee=cfg.get("receipt_addressee", "天山アルテック株式会社"),
    )


@app.post("/api/export")
def export_endpoint(req: ExportRequest) -> dict[str, Any]:
    cfg = load_config()
    if not req.items:
        raise HTTPException(status_code=400, detail="出力対象の明細が 0 件です")

    template_path = (req.template_path or cfg.get("template_path", "")).strip()
    if not template_path and cfg.get("reports_dir"):
        prev = inspect_previous_reports(cfg.get("reports_dir", ""))
        if prev.get("found"):
            template_path = prev["latest_report_path"]

    output_dir = (req.output_dir or cfg.get("output_dir") or cfg.get("reports_dir") or "").strip()

    try:
        result = export_expense_report(
            items=req.items,
            receipt_links=req.receipt_links,
            creator_name=req.creator_name or cfg.get("creator_name", "川端"),
            applicant_name=req.applicant_name or cfg.get("applicant_name", "冯熙"),
            department=req.department or cfg.get("department", "天山アルテック大阪事務所"),
            application_date=req.application_date,
            creation_date=req.creation_date,
            template_path=template_path,
            screenshot_dir=cfg.get("screenshot_dir", ""),
            output_dir=output_dir,
        )
        if req.upload_to_onedrive:
            od_folder = (req.onedrive_output_dir or cfg.get("onedrive_output_dir") or cfg.get("onedrive_reports_dir") or "").strip()
            out_bytes = Path(result["output_path"]).read_bytes()
            od_res = onedrive.upload_file_bytes(
                cfg.get("onedrive_client_id", ""),
                cfg.get("onedrive_tenant_id", "common"),
                od_folder,
                result["filename"],
                out_bytes,
            )
            result["onedrive_upload"] = od_res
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
