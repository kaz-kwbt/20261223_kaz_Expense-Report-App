from __future__ import annotations

from collections import Counter, defaultdict
from typing import Any

from app.rules import load_rules


def validate_expense_report(
    items: list[dict[str, Any]],
    receipt_links: list[dict[str, Any]],
    receipt_addressee: str = "天山アルテック株式会社",
) -> dict[str, Any]:
    """Run automated Step 4 checks on Sheet1 items and Sheet2 receipt links."""
    rules = load_rules()
    category_notes = {
        c["name"]: c.get("note", "") for c in rules.get("categories", [])
    }

    errors: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []

    # Assign sequential 1..N item numbers
    numbered_items: list[dict[str, Any]] = []
    for idx, item in enumerate(items, start=1):
        numbered_items.append({**item, "no": idx})

    item_by_no = {i["no"]: i for i in numbered_items}
    required_receipt_nos = {
        i["no"] for i in numbered_items if i.get("has_receipt", "有") == "有"
    }

    # Build Sheet2 coverage from electronic receipt_links + paper items
    sheet2_occurrences: list[int] = []
    paper_items: list[dict[str, Any]] = []

    for item in numbered_items:
        no = item["no"]
        if item.get("has_receipt", "有") == "有" and item.get("receipt_type") == "paper":
            sheet2_occurrences.append(no)
            paper_items.append(
                {
                    "no": no,
                    "date": item.get("date", ""),
                    "payee": item.get("payee", ""),
                    "amount": int(item.get("amount", 0)),
                }
            )

    for link in receipt_links:
        for raw_no in link.get("item_nos", []):
            try:
                sheet2_occurrences.append(int(raw_no))
            except (TypeError, ValueError):
                continue

    counts = Counter(sheet2_occurrences)
    covered_nos = set(counts.keys())

    # 1. Missing receipt coverage (Sheet1 証票=有 but missing in Sheet2)
    missing_nos = sorted(required_receipt_nos - covered_nos)
    if missing_nos:
        errors.append(
            {
                "code": "sheet2_missing",
                "title": "Sheet2 に領収書が未登録の項目があります",
                "detail": f"番号 {', '.join(map(str, missing_nos))} は証票「有」ですが、画像も「紙」も紐づいていません。",
                "item_nos": missing_nos,
            }
        )

    # 2. Duplicate numbers in Sheet2 (catches human copy/paste errors like No.23 duplicate)
    duplicate_nos = sorted(no for no, c in counts.items() if c > 1)
    if duplicate_nos:
        errors.append(
            {
                "code": "sheet2_duplicate",
                "title": "Sheet2 に重複した番号があります",
                "detail": f"番号 {', '.join(map(str, duplicate_nos))} が複数の領収書（「紙」または画像）に重複登録されています。",
                "item_nos": duplicate_nos,
            }
        )

    # 3. Orphan numbers in Sheet2 (referencing nonexistent or 証票=無 items)
    orphan_nos = sorted(no for no in covered_nos if no not in required_receipt_nos)
    if orphan_nos:
        warnings.append(
            {
                "code": "sheet2_orphan",
                "title": "証票「無」または対象外の番号が Sheet2 に含まれています",
                "detail": f"番号 {', '.join(map(str, orphan_nos))} の紐づけを確認してください。",
                "item_nos": orphan_nos,
            }
        )

    # 4. Empty required fields on Sheet1
    missing_category = [i["no"] for i in numbered_items if not (i.get("category") or "").strip()]
    if missing_category:
        errors.append(
            {
                "code": "missing_category",
                "title": "「内容（科目）」が未入力の行があります",
                "detail": f"番号 {', '.join(map(str, missing_category))} の内容を入力してください。",
                "item_nos": missing_category,
            }
        )

    missing_payee = [i["no"] for i in numbered_items if not (i.get("payee") or "").strip()]
    if missing_payee:
        errors.append(
            {
                "code": "missing_payee",
                "title": "「支払先」が未入力の行があります",
                "detail": f"番号 {', '.join(map(str, missing_payee))} の支払先を入力してください。",
                "item_nos": missing_payee,
            }
        )

    # 5. Zero or negative amounts
    zero_nos = [i["no"] for i in numbered_items if int(i.get("amount", 0)) == 0]
    if zero_nos:
        warnings.append(
            {
                "code": "zero_amount",
                "title": "金額が 0 円の行が含まれています",
                "detail": f"番号 {', '.join(map(str, zero_nos))} が精算対象として必要か確認してください。",
                "item_nos": zero_nos,
            }
        )

    neg_nos = [i["no"] for i in numbered_items if int(i.get("amount", 0)) < 0]
    if neg_nos:
        warnings.append(
            {
                "code": "negative_amount",
                "title": "マイナス金額（返金・取消）が含まれています",
                "detail": f"番号 {', '.join(map(str, neg_nos))} が取消ペアの残骸でないか確認してください。",
                "item_nos": neg_nos,
            }
        )

    # 6. Category notes reminder (e.g. 要確認メモあり)
    note_items: list[str] = []
    for i in numbered_items:
        cat = (i.get("category") or "").strip()
        note = category_notes.get(cat, "")
        if "要確認" in note:
            note_items.append(f"No.{i['no']} {cat}（{note}）")
    if note_items:
        warnings.append(
            {
                "code": "category_memo",
                "title": "手順書に「要確認メモ」がある科目が含まれています",
                "detail": " / ".join(note_items),
                "item_nos": [],
            }
        )

    # Category totals & grand total
    cat_totals: dict[str, int] = defaultdict(int)
    cat_counts: dict[str, int] = defaultdict(int)
    grand_total = 0
    for i in numbered_items:
        amt = int(i.get("amount", 0))
        cat = (i.get("category") or "未分類").strip() or "未分類"
        cat_totals[cat] += amt
        cat_counts[cat] += 1
        grand_total += amt

    category_summary = [
        {"category": cat, "count": cat_counts[cat], "amount": amt}
        for cat, amt in sorted(cat_totals.items(), key=lambda x: x[1], reverse=True)
    ]

    return {
        "ok": len(errors) == 0,
        "item_count": len(numbered_items),
        "grand_total": grand_total,
        "electronic_receipt_count": len(receipt_links),
        "paper_receipt_count": len(paper_items),
        "paper_items": paper_items,
        "receipt_addressee": receipt_addressee,
        "errors": errors,
        "warnings": warnings,
        "category_summary": category_summary,
    }
