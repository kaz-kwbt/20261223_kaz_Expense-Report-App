from __future__ import annotations

import io
from copy import copy
from datetime import date, datetime
from pathlib import Path
from typing import Any

import openpyxl
from openpyxl.drawing.image import Image as XLImage
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter
from PIL import Image as PILImage, ImageOps

from app.config import DEFAULT_OUTPUT_DIR
from app.receipts import resolve_receipt_id

FONT_NAME = "ＭＳ Ｐゴシック"
THIN_SIDE = Side(style="thin", color="000000")
DOUBLE_SIDE = Side(style="double", color="000000")
THIN_BORDER = Border(left=THIN_SIDE, right=THIN_SIDE, top=THIN_SIDE, bottom=THIN_SIDE)
HEADER_FILL = PatternFill(start_color="C0C0C0", end_color="C0C0C0", fill_type="solid")
TOTAL_FILL = PatternFill(start_color="CCFFFF", end_color="CCFFFF", fill_type="solid")


def _parse_date(val: str | date | datetime | None) -> date | None:
    if val is None:
        return None
    if isinstance(val, datetime):
        return val.date()
    if isinstance(val, date):
        return val
    s = str(val).strip()
    if not s:
        return None
    for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%m/%d/%Y"):
        try:
            return datetime.strptime(s, fmt).date()
        except ValueError:
            continue
    return None


def _copy_cell_style(src, dst) -> None:
    if src.has_style:
        dst.font = copy(src.font)
        dst.fill = copy(src.fill)
        dst.border = copy(src.border)
        dst.alignment = copy(src.alignment)
        dst.number_format = src.number_format


def _create_builtin_workbook() -> openpyxl.Workbook:
    """Create a fresh workbook faithfully matching the company expense report layout."""
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Sheet1"

    # Column widths matching template
    col_widths = {
        "A": 8.3,
        "B": 11.0,
        "C": 13.0,
        "D": 31.0,
        "E": 5.5,
        "F": 13.0,
        "G": 38.0,
    }
    for col, w in col_widths.items():
        ws.column_dimensions[col].width = w

    # Row heights
    ws.row_dimensions[1].height = 24.0
    ws.row_dimensions[2].height = 6.0
    ws.row_dimensions[3].height = 17.5
    ws.row_dimensions[4].height = 17.5
    ws.row_dimensions[5].height = 17.5
    ws.row_dimensions[6].height = 6.0
    ws.row_dimensions[7].height = 30.0
    for r in range(8, 35):
        ws.row_dimensions[r].height = 22.0

    # Title
    ws["B1"] = "経費精算書"
    ws["B1"].font = Font(name=FONT_NAME, size=20, bold=False)

    # Header block
    meta_rows = [
        (3, "[ 氏　名 ]", ""),
        (4, "[ 所　属 ]", ""),
        (5, "[ 申請日 ]", None),
    ]
    for r, label, val in meta_rows:
        ws.cell(r, 2, label).font = Font(name=FONT_NAME, size=11)
        c = ws.cell(r, 3, val)
        c.font = Font(name=FONT_NAME, size=11)
        if r == 5:
            c.number_format = "mm-dd-yy"

    # President signature box F3:F5
    ws.merge_cells("F3:F5")
    ws["F3"] = "社長サイン"
    ws["F3"].font = Font(name=FONT_NAME, size=10)
    ws["F3"].alignment = Alignment(horizontal="center", vertical="top")
    for r in range(3, 6):
        ws.cell(r, 6).border = THIN_BORDER

    # Table header row 7
    headers = {
        2: "日　付",
        3: "内　　容",
        4: "支払先",
        5: "証票",
        6: "金　額",
        7: "備　考",
    }
    ws.cell(7, 1, "").border = THIN_BORDER
    ws.cell(7, 1).fill = HEADER_FILL
    for col, text in headers.items():
        cell = ws.cell(7, col, text)
        cell.font = Font(name=FONT_NAME, size=11, bold=False)
        cell.fill = HEADER_FILL
        cell.border = THIN_BORDER
        cell.alignment = Alignment(horizontal="center", vertical="center")

    # Data rows 8..33 (26 default slots)
    for r in range(8, 34):
        for col in range(1, 8):
            cell = ws.cell(r, col)
            cell.font = Font(name=FONT_NAME, size=11)
            cell.border = THIN_BORDER
            if col == 1:
                cell.alignment = Alignment(horizontal="center", vertical="center")
            elif col == 2:
                cell.number_format = "mm-dd-yy"
                cell.alignment = Alignment(horizontal="center", vertical="center")
            elif col == 5:
                cell.alignment = Alignment(horizontal="center", vertical="center")
            elif col == 6:
                cell.number_format = "#,##0_);[Red](#,##0)"
                cell.alignment = Alignment(horizontal="right", vertical="center")
            else:
                cell.alignment = Alignment(horizontal="left", vertical="center")

    # Total row 34
    ws["E34"] = "合計"
    ws["E34"].font = Font(name=FONT_NAME, size=11)
    ws["E34"].fill = TOTAL_FILL
    ws["E34"].border = THIN_BORDER
    ws["E34"].alignment = Alignment(horizontal="center", vertical="center")

    ws["F34"] = "=SUM(F8:F33)"
    ws["F34"].font = Font(name=FONT_NAME, size=11, bold=True)
    ws["F34"].fill = TOTAL_FILL
    ws["F34"].border = THIN_BORDER
    ws["F34"].number_format = r"#,##0;[Red]\-#,##0;#"
    ws["F34"].alignment = Alignment(horizontal="right", vertical="center")

    # Print setup (A4 portrait fit to 1 page wide)
    ws.page_setup.orientation = ws.ORIENTATION_PORTRAIT
    ws.page_setup.paperSize = ws.PAPERSIZE_A4
    ws.sheet_properties.pageSetUpPr.fitToPage = True
    ws.page_setup.fitToWidth = 1
    ws.page_setup.fitToHeight = 1

    wb.create_sheet("Sheet2")
    return wb


def _find_total_row(ws) -> int:
    for r in range(15, ws.max_row + 5):
        val = ws.cell(r, 5).value
        if isinstance(val, str) and "合計" in val.replace(" ", "").replace("　", ""):
            return r
    return 34


def _prepare_sheet1(
    wb: openpyxl.Workbook,
    *,
    applicant_name: str,
    department: str,
    application_date: date,
    items: list[dict[str, Any]],
) -> None:
    ws = wb["Sheet1"] if "Sheet1" in wb.sheetnames else wb.worksheets[0]

    ws["C3"] = applicant_name
    ws["C4"] = department
    ws["C5"] = application_date

    start_row = 8
    total_row = _find_total_row(ws)
    capacity = total_row - start_row

    # Dynamically expand if more items than template capacity
    if len(items) > capacity:
        extra = len(items) - capacity
        ws.insert_rows(total_row, amount=extra)
        for new_r in range(total_row, total_row + extra):
            ws.row_dimensions[new_r].height = ws.row_dimensions[start_row].height or 22.0
            for col in range(1, 8):
                _copy_cell_style(ws.cell(start_row, col), ws.cell(new_r, col))
        total_row += extra

    # Clear all item rows cleanly before writing
    for r in range(start_row, total_row):
        for col in range(1, 8):
            ws.cell(r, col).value = None

    # Write expense rows
    for idx, item in enumerate(items, start=1):
        r = start_row + idx - 1
        d = _parse_date(item.get("date"))
        ws.cell(r, 1, idx)
        ws.cell(r, 2, d if d else item.get("date", ""))
        ws.cell(r, 3, (item.get("category") or "").strip())
        ws.cell(r, 4, (item.get("payee") or "").strip())
        ws.cell(r, 5, (item.get("has_receipt") or "有").strip())
        ws.cell(r, 6, int(item.get("amount", 0)))
        ws.cell(r, 7, (item.get("remarks") or "").strip())

    # Update SUM formula
    ws.cell(total_row, 6, f"=SUM(F{start_row}:F{total_row - 1})")


def _prepare_sheet2(
    wb: openpyxl.Workbook,
    *,
    items: list[dict[str, Any]],
    receipt_links: list[dict[str, Any]],
    screenshot_dir: str,
) -> list[io.BytesIO]:
    """Rebuild Sheet2 cleanly with '紙' rows and cell-fitted receipt images."""
    if "Sheet2" in wb.sheetnames:
        idx = wb.sheetnames.index("Sheet2")
        del wb["Sheet2"]
        ws2 = wb.create_sheet("Sheet2", index=idx)
    else:
        ws2 = wb.create_sheet("Sheet2")

    ws2.column_dimensions["A"].width = 11.0
    ws2.column_dimensions["B"].width = 70.0  # ~495px wide

    # Header row
    ws2.row_dimensions[1].height = 24.0
    for col, title in ((1, "番号"), (2, "領収書")):
        cell = ws2.cell(1, col, title)
        cell.font = Font(name=FONT_NAME, size=11, bold=True)
        cell.fill = HEADER_FILL
        cell.border = THIN_BORDER
        cell.alignment = Alignment(horizontal="center", vertical="center")

    # Assemble ordered entries: paper items + electronic receipt links
    entries: list[dict[str, Any]] = []

    for idx, item in enumerate(items, start=1):
        if item.get("has_receipt", "有") == "有" and item.get("receipt_type") == "paper":
            entries.append(
                {
                    "sort_key": idx,
                    "item_nos": [idx],
                    "kind": "paper",
                }
            )

    for link in receipt_links:
        nos = sorted({int(n) for n in link.get("item_nos", []) if str(n).isdigit()})
        if not nos:
            continue
        entries.append(
            {
                "sort_key": nos[0],
                "item_nos": nos,
                "kind": "image",
                "image_id": link.get("image_id", ""),
                "label": link.get("label", ""),
            }
        )

    entries.sort(key=lambda e: (e["sort_key"], 0 if e["kind"] == "paper" else 1))

    # Max image display dimensions inside col B (width=70 ≈ 490px)
    max_img_w_px = 465
    max_img_h_px = 420
    keep_buffers: list[io.BytesIO] = []

    cur_row = 2
    for entry in entries:
        nos = entry["item_nos"]
        a_cell = ws2.cell(cur_row, 1, nos[0] if len(nos) == 1 else "\n".join(map(str, nos)))
        a_cell.font = Font(name=FONT_NAME, size=11)
        a_cell.border = THIN_BORDER
        a_cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)

        b_cell = ws2.cell(cur_row, 2)
        b_cell.font = Font(name=FONT_NAME, size=11)
        b_cell.border = THIN_BORDER

        if entry["kind"] == "paper":
            b_cell.value = "紙"
            b_cell.alignment = Alignment(horizontal="left", vertical="center")
            ws2.row_dimensions[cur_row].height = max(26.0, 18.0 * len(nos) + 8.0)
        else:
            img_id = entry.get("image_id", "")
            img_path = resolve_receipt_id(img_id, screenshot_dir)
            with PILImage.open(img_path) as pil_img:
                pil_img = ImageOps.exif_transpose(pil_img)
                if pil_img.mode not in ("RGB", "RGBA"):
                    pil_img = pil_img.convert("RGB")
                orig_w, orig_h = pil_img.size

                # Scale down proportionally to fit neatly inside cell frame
                scale = min(max_img_w_px / max(orig_w, 1), max_img_h_px / max(orig_h, 1), 1.0)
                disp_w = max(1, int(round(orig_w * scale)))
                disp_h = max(1, int(round(orig_h * scale)))

                # Also keep stored image reasonably sized (~2x display for crisp print quality)
                save_scale = min((max_img_w_px * 2) / max(orig_w, 1), (max_img_h_px * 2) / max(orig_h, 1), 1.0)
                if save_scale < 1.0:
                    pil_img = pil_img.resize(
                        (max(1, int(round(orig_w * save_scale))), max(1, int(round(orig_h * save_scale)))),
                        PILImage.Resampling.LANCZOS,
                    )

                buf = io.BytesIO()
                pil_img.save(buf, format="PNG", optimize=True)
                buf.seek(0)
                keep_buffers.append(buf)

            xl_img = XLImage(buf)
            xl_img.width = disp_w
            xl_img.height = disp_h
            ws2.add_image(xl_img, f"B{cur_row}")

            # 1 px ≈ 0.75 pt; add padding so image stays inside borders
            ws2.row_dimensions[cur_row].height = max(disp_h * 0.75 + 14.0, 24.0 * len(nos) + 8.0)

        cur_row += 1

    last_row = max(1, cur_row - 1)
    ws2.auto_filter.ref = f"A1:B{last_row}"
    ws2.page_setup.orientation = ws2.ORIENTATION_PORTRAIT
    ws2.page_setup.paperSize = ws2.PAPERSIZE_A4
    ws2.sheet_properties.pageSetUpPr.fitToPage = True
    ws2.page_setup.fitToWidth = 1
    ws2.page_setup.fitToHeight = 0

    return keep_buffers


def build_output_filename(creator_name: str, creation_date: date) -> str:
    safe_creator = "".join(
        c for c in (creator_name or "川端").strip() if c not in r'\/:*?"<>|'
    ) or "川端"
    return f"{creation_date.strftime('%Y%m%d')}_{safe_creator}_経費精算書.xlsx"


def resolve_non_overwriting_path(output_dir: Path, filename: str) -> Path:
    output_dir.mkdir(parents=True, exist_ok=True)
    candidate = output_dir / filename
    if not candidate.exists():
        return candidate
    stem = candidate.stem
    suffix = candidate.suffix
    counter = 2
    while True:
        alt = output_dir / f"{stem}_{counter}{suffix}"
        if not alt.exists():
            return alt
        counter += 1


def export_expense_report(
    *,
    items: list[dict[str, Any]],
    receipt_links: list[dict[str, Any]],
    creator_name: str,
    applicant_name: str,
    department: str,
    application_date: str | None = None,
    creation_date: str | None = None,
    template_path: str = "",
    screenshot_dir: str = "",
    output_dir: str = "",
) -> dict[str, Any]:
    """Generate the expense report Excel file without ever overwriting existing reports or templates."""
    app_date = _parse_date(application_date) or date.today()
    create_date = _parse_date(creation_date) or date.today()

    # Load template strictly from in-memory bytes if provided and exists
    used_template = ""
    if template_path and Path(template_path).is_file():
        tpl_bytes = Path(template_path).read_bytes()
        wb = openpyxl.load_workbook(io.BytesIO(tpl_bytes))
        used_template = str(Path(template_path))
    else:
        wb = _create_builtin_workbook()

    _prepare_sheet1(
        wb,
        applicant_name=applicant_name.strip() or "冯熙",
        department=department.strip() or "天山アルテック大阪事務所",
        application_date=app_date,
        items=items,
    )
    # Keep image BytesIO objects alive until wb.save() completes
    _buffers = _prepare_sheet2(
        wb,
        items=items,
        receipt_links=receipt_links,
        screenshot_dir=screenshot_dir,
    )

    target_dir = Path(output_dir) if output_dir else DEFAULT_OUTPUT_DIR
    base_filename = build_output_filename(creator_name, create_date)
    out_path = resolve_non_overwriting_path(target_dir, base_filename)
    wb.save(out_path)
    wb.close()
    del _buffers

    return {
        "filename": out_path.name,
        "output_path": str(out_path),
        "used_template": used_template or "内蔵フォーマット（会社書式準拠）",
        "item_count": len(items),
        "grand_total": sum(int(i.get("amount", 0)) for i in items),
        "renamed_to_avoid_overwrite": out_path.name != base_filename,
    }
