from __future__ import annotations

import hashlib
import io
from datetime import date, datetime
from pathlib import Path

import openpyxl
from fastapi.testclient import TestClient
from PIL import Image

from app import main as main_mod
from app import onedrive as onedrive_mod
from app import receipts as receipts_mod
from app import rules as rules_mod
from app.calendar_ics import parse_ics_events
from app.exporter import build_output_filename, export_expense_report
from app.ledger import read_ledger
from app.main import app
from app.validator import validate_expense_report


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _create_mock_ledger(path: Path) -> None:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "记账_日元"
    headers = ["时间", "位置", "摘要", "借方", "贷方", "金额"]
    for idx, h in enumerate(headers, start=2):
        ws.cell(11, idx, h)

    # Deliberately out-of-order rows + edge cases (0 yen, internal transfer, refund pair)
    rows = [
        (datetime(2026, 11, 10, 9, 0), "ビバホーム", "アルミブロック、ボルト", "应收账款 天山アルテック", "现金", 2480),
        (datetime(2026, 11, 2, 8, 30), "西鉄柳川駅", "西鉄", "应收账款 天山アルテック", "ICOCA", 860),
        (datetime(2026, 11, 5, 14, 0), "Trip.com", "福岡ホテル", "应收账款 天山アルテック", "信用卡 三井住友VISA", 12000),
        (datetime(2026, 11, 6, 10, 0), "Trip.com", "福岡ホテル取消", "应收账款 天山アルテック", "信用卡 三井住友VISA", -12000),
        (datetime(2026, 11, 30, 18, 0), "三井住友银行", "中国元日本円戻し", "应收账款 天山アルテック", "中国川端資本", 0),
        (datetime(2026, 11, 4, 12, 0), "別会社テスト", "備品", "应收账款 智科環球", "现金", 500),
    ]
    for r_offset, row in enumerate(rows, start=12):
        for c_offset, val in enumerate(row, start=2):
            ws.cell(r_offset, c_offset, val)

    wb.save(path)
    wb.close()


def test_ledger_readonly_sorting_and_edge_cases(tmp_path: Path) -> None:
    ledger_file = tmp_path / "ledger.xlsx"
    _create_mock_ledger(ledger_file)
    before_hash = _sha256(ledger_file)

    res = read_ledger(
        ledger_path=str(ledger_file),
        sheet_name="记账_日元",
        debit_filter="应收账款 天山アルテック",
    )

    # File MUST remain byte-for-byte identical (strict read-only)
    assert _sha256(ledger_file) == before_hash

    items = res["items"]
    assert len(items) == 5  # 智科環球 row excluded

    # Strictly sorted ascending by date in memory & includes time display
    dates = [i["date"] for i in items]
    assert dates == sorted(dates)
    assert items[0]["location"] == "西鉄柳川駅"
    assert items[0]["datetime_display"] == "2026-11-02 08:30"
    assert items[0]["time"] == "08:30"
    assert items[0]["category"] == "出張旅費"
    assert items[0]["payee"] == "西鉄"
    assert items[0]["remarks"] == "西鉄柳川駅"
    assert items[0]["receipt_type"] == "electronic"

    # Refund pair detected
    trip_items = [i for i in items if i["location"] == "Trip.com"]
    assert len(trip_items) == 2
    assert all("refund_pair" in i["flags"] for i in trip_items)
    assert trip_items[0]["refund_pair_id"] == trip_items[1]["id"]

    # 0-yen internal transfer auto-deselected
    zero_row = [i for i in items if i["amount"] == 0][0]
    assert zero_row["selected"] is False
    assert "zero_amount" in zero_row["flags"]
    assert "internal_transfer" in zero_row["flags"]


def test_learning_dictionary_persistence(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(rules_mod, "USER_RULES_PATH", tmp_path / "rules.json")

    rules_mod.learn_rule(
        location="星乃珈琲店 梅田",
        summary="打合せコーヒー",
        category="会議費",
        payee="星乃珈琲店",
        remarks="顧客打合せ",
        receipt_type="paper",
    )
    loaded = rules_mod.load_rules()
    # Exact match
    est = rules_mod.estimate_expense_fields(
        location="星乃珈琲店 梅田",
        summary="打合せコーヒー",
        credit="现金",
        amount=1100,
        rules=loaded,
    )
    assert est["confidence"] == "learned"
    assert est["category"] == "会議費"
    assert est["payee"] == "星乃珈琲店"
    assert est["remarks"] == "顧客打合せ"
    assert est["receipt_type"] == "paper"

    # Location match with different summary in a future month ALSO inherits learned payee!
    est_next_month = rules_mod.estimate_expense_fields(
        location="星乃珈琲店 梅田",
        summary="来客用アイスコーヒー",
        credit="现金",
        amount=900,
        rules=loaded,
    )
    assert est_next_month["confidence"] == "learned"
    assert est_next_month["category"] == "会議費"
    assert est_next_month["payee"] == "星乃珈琲店"
    assert est_next_month["remarks"] == "来客用アイスコーヒー"
    assert "星乃珈琲店 梅田" in est_next_month["change_notes"]["payee"]


def test_validation_detects_missing_and_duplicate() -> None:
    items = [
        {"date": "2026-11-02", "category": "出張旅費", "payee": "西鉄", "has_receipt": "有", "receipt_type": "electronic", "amount": 860},
        {"date": "2026-11-03", "category": "出張旅費", "payee": "JR", "has_receipt": "有", "receipt_type": "electronic", "amount": 1200},
        {"date": "2026-11-04", "category": "実験用品", "payee": "ビバホーム", "has_receipt": "有", "receipt_type": "paper", "amount": 2480},
    ]
    # No.1 duplicated, No.2 missing
    bad = validate_expense_report(
        items,
        [
            {"image_id": "upload::a.png", "item_nos": [1]},
            {"image_id": "upload::b.png", "item_nos": [1]},
        ],
    )
    assert bad["ok"] is False
    codes = {e["code"] for e in bad["errors"]}
    assert "sheet2_missing" in codes
    assert "sheet2_duplicate" in codes

    # Fixed: one image covers [1, 2], No.3 is paper
    good = validate_expense_report(
        items,
        [{"image_id": "upload::a.png", "item_nos": [1, 2]}],
    )
    assert good["ok"] is True
    assert good["grand_total"] == 4540
    assert good["paper_receipt_count"] == 1


def test_export_creator_applicant_dynamic_rows_and_no_overwrite(tmp_path: Path) -> None:
    # Create dummy screenshot in screenshot_dir
    shot_dir = tmp_path / "shots"
    shot_dir.mkdir()
    img_path = shot_dir / "icoca.png"
    Image.new("RGB", (600, 900), color=(40, 120, 200)).save(img_path)

    # 30 items (> 26 default template slots) to test dynamic row insertion + datetime with date-only format
    items = [
        {
            "date": f"2026-11-{(i % 28) + 1:02d}",
            "datetime_display": f"2026-11-{(i % 28) + 1:02d} 08:30",
            "category": "出張旅費",
            "payee": f"鉄道会社{i}",
            "has_receipt": "有",
            "receipt_type": "electronic" if i <= 2 else "paper",
            "amount": 1000,
            "remarks": f"駅{i}",
        }
        for i in range(1, 31)
    ]

    out_dir = tmp_path / "out"
    res1 = export_expense_report(
        items=items,
        receipt_links=[{"image_id": "folder::icoca.png", "item_nos": [1, 2]}],
        creator_name="川端",
        applicant_name="冯熙",
        department="天山アルテック大阪事務所",
        application_date="2026-12-23",
        creation_date="2026-12-23",
        screenshot_dir=str(shot_dir),
        output_dir=str(out_dir),
    )

    assert res1["filename"] == build_output_filename("川端", date(2026, 12, 23))
    assert res1["filename"] == "20261223_川端_経費精算書.xlsx"
    assert res1["renamed_to_avoid_overwrite"] is False

    wb = openpyxl.load_workbook(res1["output_path"])
    ws1 = wb["Sheet1"]
    assert ws1["C3"].value == "冯熙"
    assert ws1["C4"].value == "天山アルテック大阪事務所"
    assert ws1["A8"].value == 1
    assert isinstance(ws1["B8"].value, datetime)
    assert ws1["B8"].value.hour == 8 and ws1["B8"].value.minute == 30
    assert "h" not in ws1["B8"].number_format.lower()
    assert ws1["A37"].value == 30
    assert ws1["E38"].value == "合計"
    assert ws1["F38"].value == "=SUM(F8:F37)"

    # Sheet2 Option A: 1 row per item, sorted by Receipt ID (E-01.., then P-01..)
    ws2 = wb["Sheet2"]
    assert [ws2.cell(1, c).value for c in range(1, 8)] == [
        "明細\n番号",
        "日付",
        "支払先",
        "金額",
        "種別",
        "証憑ID",
        "証憑",
    ]
    assert ws2.column_dimensions["G"].width >= 90
    # E-01 first row (No.1) has embedded image
    assert ws2["A2"].value == 1
    assert ws2["E2"].value == "電子"
    assert ws2["F2"].value == "E-01"
    # E-01 second row (No.2) references E-01 without duplicating image
    assert ws2["A3"].value == 2
    assert ws2["E3"].value == "電子"
    assert ws2["F3"].value == "E-01"
    assert "E-01" in str(ws2["G3"].value)
    assert "No.1" in str(ws2["G3"].value)
    assert len(ws2._images) == 1
    # Paper items follow as P-01.. with generous paste height
    assert ws2["A4"].value == 3
    assert ws2["E4"].value == "紙"
    assert ws2["F4"].value == "P-01"
    assert ws2["G4"].value == "紙"
    assert ws2.row_dimensions[4].height >= 350
    assert ws2.auto_filter.ref == "A1:G31"
    wb.close()

    # Second export with only 3 items: Sheet1 shrinks tightly to 3 rows (rows 8..10, 合計 on row 11)
    # and MUST NOT overwrite existing file
    res2 = export_expense_report(
        items=items[:3],
        receipt_links=[{"image_id": "folder::icoca.png", "item_nos": [1, 2]}],
        creator_name="川端",
        applicant_name="冯熙",
        department="天山アルテック大阪事務所",
        application_date="2026-12-23",
        creation_date="2026-12-23",
        screenshot_dir=str(shot_dir),
        output_dir=str(out_dir),
    )
    assert res2["filename"] == "20261223_川端_経費精算書_2.xlsx"
    assert res2["renamed_to_avoid_overwrite"] is True

    wb2 = openpyxl.load_workbook(res2["output_path"])
    ws1_small = wb2["Sheet1"]
    assert ws1_small["A8"].value == 1
    assert ws1_small["A10"].value == 3
    assert ws1_small["E11"].value == "合計"
    assert ws1_small["F11"].value == "=SUM(F8:F10)"
    wb2.close()


def test_api_smoke() -> None:
    client = TestClient(app)
    r_index = client.get("/")
    assert r_index.status_code == 200
    assert "経費精算書作成アプリ" in r_index.text

    r_meta = client.get("/api/meta")
    assert r_meta.status_code == 200
    assert r_meta.json()["version"] == "0.9.1"
    assert "ledger_path" not in r_meta.json()["config"]
    assert "web_excel_url" in r_meta.json()["config"]
    assert "google_calendar_url" in r_meta.json()["config"]
    assert "google_calendar_ical_url" in r_meta.json()["config"]
    assert "onedrive_client_id" in r_meta.json()["config"]
    assert "onedrive_status" in r_meta.json()

    r_rules = client.get("/api/rules")
    assert r_rules.status_code == 200
    assert "categories" in r_rules.json()
    assert len(r_rules.json()["keyword_rules"]) >= 6


def test_ledger_upload_endpoint(tmp_path: Path) -> None:
    ledger_file = tmp_path / "drop_ledger.xlsx"
    _create_mock_ledger(ledger_file)
    client = TestClient(app)
    with ledger_file.open("rb") as f:
        r = client.post(
            "/api/ledger/upload",
            files={"file": ("drop_ledger.xlsx", f, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            data={"sheet_name": "记账_日元", "debit_filter": "应收账款 天山アルテック"},
        )
    assert r.status_code == 200
    body = r.json()
    assert body["total_extracted"] == 5
    assert [i["date"] for i in body["items"]] == sorted(i["date"] for i in body["items"])


def test_ical_parser_jst_and_recurring() -> None:
    ics = (
        b"BEGIN:VCALENDAR\r\n"
        b"VERSION:2.0\r\n"
        b"BEGIN:VEVENT\r\n"
        b"SUMMARY:Fukuoka Trip\r\n"
        b"DTSTART;VALUE=DATE:20261102\r\n"
        b"DTEND;VALUE=DATE:20261103\r\n"
        b"END:VEVENT\r\n"
        b"BEGIN:VEVENT\r\n"
        b"SUMMARY:Weekly Sync\r\n"
        b"DTSTART:20261102T010000Z\r\n"
        b"DTEND:20261102T020000Z\r\n"
        b"RRULE:FREQ=WEEKLY;COUNT=2\r\n"
        b"END:VEVENT\r\n"
        b"END:VCALENDAR\r\n"
    )
    events = parse_ics_events(ics, date(2026, 11, 1), date(2026, 11, 15))
    assert "2026-11-02" in events
    assert "2026-11-09" in events
    # 01:00 UTC == 10:00 JST
    times_nov2 = [(e["time"], e["summary"]) for e in events["2026-11-02"]]
    assert ("終日", "Fukuoka Trip") in times_nov2
    assert ("10:00", "Weekly Sync") in times_nov2
    assert ("10:00", "Weekly Sync") in [(e["time"], e["summary"]) for e in events["2026-11-09"]]


def test_pdf_receipt_rendering_and_cache(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(receipts_mod, "UPLOADS_DIR", tmp_path / "uploads")
    # Build a valid 2-page PDF in memory using Pillow
    pdf_buf = io.BytesIO()
    p1 = Image.new("RGB", (300, 400), color=(240, 240, 255))
    p2 = Image.new("RGB", (300, 400), color=(255, 240, 240))
    p1.save(pdf_buf, format="PDF", save_all=True, append_images=[p2])
    pdf_bytes = pdf_buf.getvalue()

    items = receipts_mod.save_uploaded_receipt("hotel_receipt.pdf", pdf_bytes, cache_key="od/hotel.pdf::2026-12-23")
    assert len(items) == 2
    assert items[0]["is_pdf"] is True
    assert items[0]["page"] == 1
    assert items[0]["total_pages"] == 2
    assert items[1]["page"] == 2

    # Second call with same cache_key hits local cache directly
    cached = receipts_mod.find_cached_cloud_receipts("od/hotel.pdf::2026-12-23", "hotel_receipt.pdf", is_pdf=True)
    assert len(cached) == 2
    assert cached[0]["id"] == items[0]["id"]


def test_draft_save_load_delete(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(main_mod, "SESSIONS_DIR", tmp_path / "sessions")
    monkeypatch.setattr(main_mod, "DRAFT_PATH", tmp_path / "sessions" / "latest_draft.json")
    client = TestClient(app)

    r0 = client.get("/api/draft")
    assert r0.status_code == 200
    assert r0.json()["exists"] is False

    r_put = client.put(
        "/api/draft",
        json={"draft": {"currentStep": 3, "workingItems": [{"id": "row_1", "amount": 860}]}},
    )
    assert r_put.status_code == 200
    assert r_put.json()["saved"] is True

    r1 = client.get("/api/draft")
    assert r1.status_code == 200
    assert r1.json()["exists"] is True
    assert r1.json()["draft"]["currentStep"] == 3

    r_del = client.delete("/api/draft")
    assert r_del.status_code == 200
    assert client.get("/api/draft").json()["exists"] is False


def test_sheet2_preserves_step3_mixed_paper_and_electronic_order(tmp_path: Path) -> None:
    shot_dir = tmp_path / "shots"
    shot_dir.mkdir()
    Image.new("RGB", (400, 500), color=(30, 80, 160)).save(shot_dir / "e1.png")
    Image.new("RGB", (400, 500), color=(80, 160, 30)).save(shot_dir / "e2.png")

    # 1: Paper, 2: Elec(E-01 with 4), 3: Paper, 4: Elec(E-01), 5: Elec(E-02)
    items = [
        {"date": "2026-11-01", "category": "実験用品", "payee": "店1", "has_receipt": "有", "receipt_type": "paper", "amount": 500},
        {"date": "2026-11-02", "category": "出張旅費", "payee": "駅2", "has_receipt": "有", "receipt_type": "electronic", "amount": 300},
        {"date": "2026-11-03", "category": "実験用品", "payee": "店3", "has_receipt": "有", "receipt_type": "paper", "amount": 700},
        {"date": "2026-11-04", "category": "出張旅費", "payee": "駅4", "has_receipt": "有", "receipt_type": "electronic", "amount": 400},
        {"date": "2026-11-05", "category": "出張旅費", "payee": "宿5", "has_receipt": "有", "receipt_type": "electronic", "amount": 9000},
    ]
    res = export_expense_report(
        items=items,
        receipt_links=[
            {"image_id": "folder::e1.png", "item_nos": [2, 4]},
            {"image_id": "folder::e2.png", "item_nos": [5]},
        ],
        creator_name="川端",
        applicant_name="冯熙",
        department="天山アルテック大阪事務所",
        screenshot_dir=str(shot_dir),
        output_dir=str(tmp_path / "out"),
    )
    wb = openpyxl.load_workbook(res["output_path"])
    ws2 = wb["Sheet2"]
    row_nos = [ws2.cell(r, 1).value for r in range(2, 7)]
    row_rids = [ws2.cell(r, 6).value for r in range(2, 7)]
    assert row_nos == [1, 2, 4, 3, 5]
    assert row_rids == ["P-01", "E-01", "E-01", "P-02", "E-02"]
    wb.close()


def test_auto_trim_and_restore_original(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(receipts_mod, "UPLOADS_DIR", tmp_path / "uploads")
    # 600x800 white page with a 200x300 dark receipt block centered inside
    img = Image.new("RGB", (600, 800), color=(255, 255, 255))
    for x in range(200, 400):
        for y in range(250, 550):
            img.putpixel((x, y), (30, 30, 30))
    buf = io.BytesIO()
    img.save(buf, format="PNG")

    saved = receipts_mod.save_uploaded_receipt("receipt_margin.png", buf.getvalue())[0]
    assert saved["auto_trimmed"] is True
    assert saved["has_original"] is True
    # Content is 200x300 + breathing margins on each side -> much smaller than 600x800, bigger than 200x300
    assert 220 <= saved["width"] < 300
    assert 320 <= saved["height"] < 400

    # Restore full original
    restored = receipts_mod.restore_original_receipt(saved["id"])
    assert restored["width"] == 600
    assert restored["height"] == 800
    assert restored["auto_trimmed"] is False

    # Re-run auto-trim
    retrimmed = receipts_mod.re_auto_trim_receipt(saved["id"])
    assert retrimmed["auto_trimmed"] is True
    assert 220 <= retrimmed["width"] < 300
    assert 320 <= retrimmed["height"] < 400


def test_onedrive_filename_checks_actual_destination_folder(monkeypatch) -> None:
    # Case 1: Destination folder does NOT contain base filename -> returns base filename (no _2!)
    monkeypatch.setattr(
        onedrive_mod,
        "list_children",
        lambda cid, tid, folder: {"entries": [{"name": "20261111_川端_経費精算書.xlsx", "is_folder": False}]},
    )
    name, renamed = onedrive_mod.resolve_non_overwriting_filename(
        "cid", "common", "Documents/経費精算", "20261224_川端_経費精算書.xlsx"
    )
    assert name == "20261224_川端_経費精算書.xlsx"
    assert renamed is False

    # Case 2: Destination folder DOES contain base filename -> returns _2
    monkeypatch.setattr(
        onedrive_mod,
        "list_children",
        lambda cid, tid, folder: {
            "entries": [{"name": "20261224_川端_経費精算書.xlsx", "is_folder": False}]
        },
    )
    name2, renamed2 = onedrive_mod.resolve_non_overwriting_filename(
        "cid", "common", "Documents/経費精算", "20261224_川端_経費精算書.xlsx"
    )
    assert name2 == "20261224_川端_経費精算書_2.xlsx"
    assert renamed2 is True
