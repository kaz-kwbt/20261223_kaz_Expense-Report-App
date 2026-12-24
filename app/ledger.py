from __future__ import annotations

import io
import re
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

import openpyxl

from app.rules import estimate_expense_fields, load_rules


def _to_date(val: Any) -> date | None:
    if val is None:
        return None
    if isinstance(val, datetime):
        return val.date()
    if isinstance(val, date):
        return val
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return None
        for fmt in (
            "%Y-%m-%d",
            "%Y/%m/%d",
            "%Y/%m/%d %H:%M",
            "%Y/%m/%d %H:%M:%S",
            "%Y-%m-%d %H:%M:%S",
            "%m/%d/%Y",
        ):
            try:
                return datetime.strptime(s, fmt).date()
            except ValueError:
                continue
    return None


def _to_datetime(val: Any) -> datetime | None:
    if val is None:
        return None
    if isinstance(val, datetime):
        return val
    if isinstance(val, date):
        return datetime(val.year, val.month, val.day)
    d = _to_date(val)
    return datetime(d.year, d.month, d.day) if d else None


def _to_int(val: Any) -> int:
    if val is None or val == "":
        return 0
    if isinstance(val, (int, float)):
        return int(round(val))
    s = str(val).strip().replace(",", "").replace("¥", "").replace("￥", "")
    if s.startswith("(") and s.endswith(")"):
        s = "-" + s[1:-1]
    try:
        return int(round(float(s)))
    except ValueError:
        return 0


def _open_workbook_readonly_bytes(path: Path) -> openpyxl.Workbook:
    """Read Excel strictly read-only from an in-memory copy so the source file is NEVER locked or modified."""
    raw_bytes = path.read_bytes()
    return openpyxl.load_workbook(io.BytesIO(raw_bytes), read_only=True, data_only=True)


def extract_last_expense_date_from_bytes(raw_bytes: bytes) -> date | None:
    wb = openpyxl.load_workbook(io.BytesIO(raw_bytes), read_only=True, data_only=True)
    try:
        ws = wb["Sheet1"] if "Sheet1" in wb.sheetnames else wb.worksheets[0]
        max_date: date | None = None
        for row in ws.iter_rows(min_row=8, max_col=6, values_only=True):
            if not row or len(row) < 2:
                continue
            d = _to_date(row[1])
            if d and (max_date is None or d > max_date):
                max_date = d
        return max_date
    finally:
        wb.close()


def inspect_previous_reports(reports_dir: str) -> dict[str, Any]:
    """Find the latest existing expense report in reports_dir and extract its last expense date."""
    result: dict[str, Any] = {
        "reports_dir": reports_dir,
        "found": False,
        "latest_report_path": "",
        "latest_report_name": "",
        "last_expense_date": None,
        "suggested_start_date": None,
        "suggested_end_date": date.today().isoformat(),
        "report_files": [],
    }
    if not reports_dir:
        return result

    folder = Path(reports_dir)
    if not folder.is_dir():
        return result

    candidates: list[Path] = []
    for p in folder.iterdir():
        if not p.is_file():
            continue
        if p.name.startswith("~$"):
            continue
        if p.suffix.lower() != ".xlsx":
            continue
        if "精算" in p.name or "expense" in p.name.lower():
            candidates.append(p)

    if not candidates:
        return result

    def _sort_key(p: Path) -> tuple[str, float]:
        m = re.match(r"^(\d{8})", p.name)
        return (m.group(1) if m else "00000000", p.stat().st_mtime)

    candidates.sort(key=_sort_key, reverse=True)
    result["report_files"] = [{"name": p.name, "path": str(p)} for p in candidates[:10]]
    latest = candidates[0]
    result["found"] = True
    result["latest_report_path"] = str(latest)
    result["latest_report_name"] = latest.name

    try:
        wb = _open_workbook_readonly_bytes(latest)
        try:
            ws = wb["Sheet1"] if "Sheet1" in wb.sheetnames else wb.worksheets[0]
            max_date: date | None = None
            for row in ws.iter_rows(min_row=8, max_col=6, values_only=True):
                if not row or len(row) < 2:
                    continue
                d = _to_date(row[1])
                if d and (max_date is None or d > max_date):
                    max_date = d
            if max_date:
                result["last_expense_date"] = max_date.isoformat()
                result["suggested_start_date"] = (max_date + timedelta(days=1)).isoformat()
        finally:
            wb.close()
    except Exception as exc:
        result["warning"] = f"前回精算書の読み取りに失敗: {exc}"

    return result


def read_ledger_bytes(
    raw_bytes: bytes,
    source_label: str,
    sheet_name: str = "记账_日元",
    debit_filter: str = "应收账款 天山アルテック",
    start_date: str | None = None,
    end_date: str | None = None,
) -> dict[str, Any]:
    """Read source ledger from in-memory bytes strictly read-only, filter, sort ascending, and estimate fields."""
    rules = load_rules()
    internal_keywords: list[str] = [
        k.lower() for k in rules.get("internal_transfer_keywords", [])
    ]

    start_d = _to_date(start_date) if start_date else None
    end_d = _to_date(end_date) if end_date else None

    wb = openpyxl.load_workbook(io.BytesIO(raw_bytes), read_only=True, data_only=True)
    try:
        if sheet_name not in wb.sheetnames:
            raise ValueError(
                f"シート '{sheet_name}' が見つかりません。利用可能なシート: {', '.join(wb.sheetnames)}"
            )
        ws = wb[sheet_name]

        header_row_idx: int | None = None
        col_map: dict[str, int] = {}
        expected_headers = {"时间", "位置", "摘要", "借方", "贷方", "金额"}

        for r_idx, row in enumerate(ws.iter_rows(min_row=1, max_row=30, values_only=True), start=1):
            row_map: dict[str, int] = {}
            for c_idx, val in enumerate(row):
                if isinstance(val, str):
                    clean = val.strip()
                    if clean in expected_headers:
                        row_map[clean] = c_idx
            if expected_headers.issubset(row_map.keys()):
                header_row_idx = r_idx
                col_map = row_map
                break

        if header_row_idx is None:
            raise ValueError(
                f"シート '{sheet_name}' 内にヘッダー行（时间/位置/摘要/借方/贷方/金额）が見つかりませんでした。"
            )

        debit_options_set: set[str] = set()
        raw_items: list[dict[str, Any]] = []

        for r_idx, row in enumerate(
            ws.iter_rows(min_row=header_row_idx + 1, values_only=True),
            start=header_row_idx + 1,
        ):
            if not row:
                continue
            max_col = max(col_map.values())
            if len(row) <= max_col:
                continue

            debit = str(row[col_map["借方"]] or "").strip()
            if debit:
                debit_options_set.add(debit)

            if debit_filter and debit != debit_filter.strip():
                continue

            dt = _to_datetime(row[col_map["时间"]])
            if dt is None:
                continue
            d = dt.date()
            if start_d and d < start_d:
                continue
            if end_d and d > end_d:
                continue

            location = str(row[col_map["位置"]] or "").strip()
            summary = str(row[col_map["摘要"]] or "").strip()
            credit = str(row[col_map["贷方"]] or "").strip()
            amount = _to_int(row[col_map["金额"]])

            combined_low = f"{location} {summary}".lower()
            is_zero = amount == 0
            is_internal = (
                location == "川端"
                or any(kw in combined_low for kw in internal_keywords)
            )
            is_negative = amount < 0

            est = estimate_expense_fields(
                location=location,
                summary=summary,
                credit=credit,
                amount=amount,
                rules=rules,
            )

            flags: list[str] = []
            if is_zero:
                flags.append("zero_amount")
            if is_internal:
                flags.append("internal_transfer")
            if is_negative:
                flags.append("negative_amount")

            has_time = dt.hour != 0 or dt.minute != 0
            raw_items.append(
                {
                    "id": f"row_{r_idx}",
                    "source_row": r_idx,
                    "datetime_iso": dt.isoformat(timespec="minutes"),
                    "datetime_display": dt.strftime("%Y-%m-%d %H:%M") if has_time else d.isoformat(),
                    "date": d.isoformat(),
                    "time": dt.strftime("%H:%M") if has_time else "",
                    "location": location,
                    "summary": summary,
                    "debit": debit,
                    "credit": credit,
                    "amount": amount,
                    "selected": not (is_zero or is_internal),
                    "flags": flags,
                    "refund_pair_id": None,
                    "category": est["category"],
                    "payee": est["payee"],
                    "remarks": est["remarks"],
                    "has_receipt": est["has_receipt"],
                    "receipt_type": est["receipt_type"],
                    "confidence": est["confidence"],
                    "match_reason": est["match_reason"],
                    "change_notes": est.get("change_notes", {}),
                }
            )
    finally:
        wb.close()

    # Sort strictly ascending by datetime in memory (source Excel file is untouched!)
    raw_items.sort(key=lambda x: (x["datetime_iso"], x["source_row"]))

    # Detect potential refund/cancellation pairs (negative amount matching positive amount within 45 days)
    used_pos_ids: set[str] = set()
    for neg in raw_items:
        if neg["amount"] >= 0:
            continue
        neg_date = date.fromisoformat(neg["date"])
        target_abs = abs(neg["amount"])
        best_match: dict[str, Any] | None = None
        best_delta = 9999
        for pos in raw_items:
            if pos["amount"] != target_abs or pos["id"] in used_pos_ids:
                continue
            pos_date = date.fromisoformat(pos["date"])
            delta = abs((neg_date - pos_date).days)
            if delta <= 45 and delta < best_delta:
                best_delta = delta
                best_match = pos
        if best_match:
            used_pos_ids.add(best_match["id"])
            neg["refund_pair_id"] = best_match["id"]
            best_match["refund_pair_id"] = neg["id"]
            if "refund_pair" not in neg["flags"]:
                neg["flags"].append("refund_pair")
            if "refund_pair" not in best_match["flags"]:
                best_match["flags"].append("refund_pair")

    # Sort debit options placing 应收账款 first
    debit_options = sorted(
        debit_options_set,
        key=lambda s: (0 if s == debit_filter else (1 if "应收账款" in s else 2), s),
    )

    return {
        "ledger_path": source_label,
        "sheet_name": sheet_name,
        "header_row": header_row_idx,
        "debit_filter": debit_filter,
        "debit_options": debit_options,
        "total_extracted": len(raw_items),
        "selected_count": sum(1 for i in raw_items if i["selected"]),
        "items": raw_items,
    }


def read_ledger(
    ledger_path: str,
    sheet_name: str = "记账_日元",
    debit_filter: str = "应收账款 天山アルテック",
    start_date: str | None = None,
    end_date: str | None = None,
) -> dict[str, Any]:
    """Read source ledger strictly read-only from a local file path."""
    path = Path(ledger_path)
    if not path.is_file():
        raise FileNotFoundError(f"仕訳帳ファイルが見つかりません: {ledger_path}")
    return read_ledger_bytes(
        raw_bytes=path.read_bytes(),
        source_label=str(path),
        sheet_name=sheet_name,
        debit_filter=debit_filter,
        start_date=start_date,
        end_date=end_date,
    )
