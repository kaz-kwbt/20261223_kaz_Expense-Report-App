from __future__ import annotations

import json
import uuid
from datetime import datetime
from typing import Any

from app.config import DATA_DIR

DEFAULT_RULES_PATH = DATA_DIR / "rules.default.json"
USER_RULES_PATH = DATA_DIR / "rules.json"


def _norm(text: str | None) -> str:
    return " ".join((text or "").strip().lower().split())


def load_rules() -> dict[str, Any]:
    default_data: dict[str, Any] = {}
    if DEFAULT_RULES_PATH.exists():
        default_data = json.loads(DEFAULT_RULES_PATH.read_text(encoding="utf-8"))

    if not USER_RULES_PATH.exists():
        return default_data

    try:
        user_data = json.loads(USER_RULES_PATH.read_text(encoding="utf-8"))
    except Exception:
        return default_data

    merged = dict(default_data)
    for k, v in user_data.items():
        merged[k] = v
    return merged


def save_rules(rules: dict[str, Any]) -> dict[str, Any]:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    USER_RULES_PATH.write_text(
        json.dumps(rules, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return rules


def learn_rule(
    *,
    location: str,
    summary: str,
    category: str,
    payee: str,
    remarks: str,
    receipt_type: str,
    has_receipt: str = "有",
    match_mode: str = "exact",
) -> dict[str, Any]:
    """Save or update a learned mapping in data/rules.json."""
    rules = load_rules()
    learned: list[dict[str, Any]] = list(rules.get("learned_rules", []))

    loc_norm = _norm(location)
    sum_norm = _norm(summary)
    if not loc_norm and not sum_norm:
        return rules

    now_iso = datetime.now().isoformat(timespec="seconds")
    updated = False
    for entry in learned:
        if (
            entry.get("match_mode", "exact") == match_mode
            and _norm(entry.get("location")) == loc_norm
            and _norm(entry.get("summary")) == sum_norm
        ):
            entry.update(
                {
                    "location": location.strip(),
                    "summary": summary.strip(),
                    "category": category.strip(),
                    "payee": payee.strip(),
                    "remarks": remarks.strip(),
                    "receipt_type": receipt_type,
                    "has_receipt": has_receipt,
                    "updated_at": now_iso,
                    "hits": int(entry.get("hits", 1)) + 1,
                }
            )
            updated = True
            break

    if not updated:
        learned.insert(
            0,
            {
                "id": uuid.uuid4().hex[:10],
                "match_mode": match_mode,
                "location": location.strip(),
                "summary": summary.strip(),
                "category": category.strip(),
                "payee": payee.strip(),
                "remarks": remarks.strip(),
                "receipt_type": receipt_type,
                "has_receipt": has_receipt,
                "updated_at": now_iso,
                "hits": 1,
            },
        )

    rules["learned_rules"] = learned
    return save_rules(rules)


def delete_learned_rule(rule_id: str) -> dict[str, Any]:
    rules = load_rules()
    rules["learned_rules"] = [
        r for r in rules.get("learned_rules", []) if r.get("id") != rule_id
    ]
    return save_rules(rules)


def add_keyword_rule(keywords: list[str], category: str) -> dict[str, Any]:
    rules = load_rules()
    clean_kws = [k.strip() for k in keywords if k.strip()]
    if not clean_kws or not category.strip():
        return rules
    kw_rules: list[dict[str, Any]] = list(rules.get("keyword_rules", []))
    kw_rules.insert(
        0,
        {
            "id": f"kw_{uuid.uuid4().hex[:8]}",
            "origin": "追加",
            "keywords": clean_kws,
            "category": category.strip(),
        },
    )
    rules["keyword_rules"] = kw_rules
    return save_rules(rules)


def delete_keyword_rule(rule_id: str) -> dict[str, Any]:
    rules = load_rules()
    rules["keyword_rules"] = [
        r for r in rules.get("keyword_rules", []) if r.get("id") != rule_id
    ]
    return save_rules(rules)


def _match_learned(
    location: str, summary: str, learned_rules: list[dict[str, Any]]
) -> dict[str, Any] | None:
    loc_norm = _norm(location)
    sum_norm = _norm(summary)

    # 1. Exact (location + summary)
    for r in learned_rules:
        if (
            r.get("match_mode", "exact") == "exact"
            and _norm(r.get("location")) == loc_norm
            and _norm(r.get("summary")) == sum_norm
        ):
            return r

    # 2. Location-only learned rule
    if loc_norm:
        for r in learned_rules:
            if r.get("match_mode") == "location" and _norm(r.get("location")) == loc_norm:
                return r

    # 3. Summary-only learned rule
    if sum_norm:
        for r in learned_rules:
            if r.get("match_mode") == "summary" and _norm(r.get("summary")) == sum_norm:
                return r

    # 4. Soft fallback: previously learned exact rule with same non-empty location
    if loc_norm:
        for r in learned_rules:
            if _norm(r.get("location")) == loc_norm and r.get("category"):
                return {**r, "_soft_location_match": True}

    return None


def estimate_expense_fields(
    *,
    location: str,
    summary: str,
    credit: str,
    amount: int,
    rules: dict[str, Any],
) -> dict[str, Any]:
    """Estimate category, payee, remarks, has_receipt, receipt_type from local rules."""
    loc = (location or "").strip()
    summ = (summary or "").strip()
    cred = (credit or "").strip()
    combined = f"{loc} {summ}"
    combined_low = combined.lower()

    # Check learned dictionary first
    learned_match = _match_learned(loc, summ, rules.get("learned_rules", []))
    if learned_match and not learned_match.get("_soft_location_match"):
        learned_payee = learned_match.get("payee", loc or summ)
        learned_remarks = learned_match.get("remarks", "")
        return {
            "category": learned_match.get("category", ""),
            "payee": learned_payee,
            "remarks": learned_remarks,
            "has_receipt": learned_match.get("has_receipt", "有"),
            "receipt_type": learned_match.get("receipt_type", "paper"),
            "confidence": "learned",
            "match_reason": "学習辞書（完全一致）",
            "change_notes": {
                "category": "学習辞書（完全一致）",
                "payee": f"位置「{loc}」→「{learned_payee}」" if loc and learned_payee != loc else (f"元(位置): {loc}" if loc else ""),
                "remarks": f"元(摘要): {summ}" if summ else "",
                "receipt_type": f"元(贷方): {cred}" if cred else "",
            },
        }

    # Determine transit operator pattern (common in 记账_日元: 位置=駅名, 摘要=鉄道会社)
    transit_operators: list[str] = rules.get("transit_operators", [])
    summ_low = summ.lower()
    matched_transit = next(
        (
            op
            for op in transit_operators
            if summ_low == op.lower()
            or (len(summ) <= 10 and op.lower() in summ_low and ("駅" in loc or not loc))
        ),
        None,
    )

    category = ""
    confidence = "unknown"
    match_reason = "未分類（要確認）"

    if learned_match and learned_match.get("_soft_location_match"):
        category = learned_match.get("category", "")
        confidence = "learned"
        match_reason = f"学習辞書（場所一致: {loc}）"
    else:
        for rule in rules.get("keyword_rules", []):
            for kw in rule.get("keywords", []):
                if kw.lower() in combined_low:
                    category = rule.get("category", "")
                    confidence = "learned"
                    match_reason = f"学習辞書（キーワード「{kw}」）"
                    break
            if category:
                break

    if learned_match and learned_match.get("_soft_location_match") and learned_match.get("payee"):
        payee = learned_match["payee"]
        remarks = summ if summ and summ != payee else (loc if loc and loc != payee else "")
        payee_note = (
            f"学習: 位置「{loc}」→「{payee}」"
            if loc and payee != loc
            else (f"元(位置): {loc}" if loc else "")
        )
    elif matched_transit:
        payee = summ
        remarks = loc if loc and loc != summ else ""
        payee_note = f"交通ルール: 摘要「{summ}」を採用（元 位置: {loc or '-'}）"
    else:
        payee = loc or summ
        remarks = summ if loc and summ and summ != loc else ""
        payee_note = f"元(位置): {loc}" if loc else (f"元(摘要): {summ}" if summ else "")

    remarks_note = (
        f"交通ルール: 位置「{loc}」→ 備考（元 摘要: {summ}）"
        if matched_transit and loc
        else (f"元(摘要): {summ}" if summ else "")
    )

    # Predict receipt type (electronic vs paper)
    receipt_type = "paper"
    has_receipt = "有"

    elec_credits = rules.get("electronic_credit_keywords", [])
    elec_merchants = rules.get("electronic_merchant_keywords", [])
    paper_merchants = rules.get("paper_merchant_keywords", [])

    if any(k.lower() in cred.lower() for k in elec_credits):
        receipt_type = "electronic"
    elif any(k.lower() in combined_low for k in elec_merchants):
        receipt_type = "electronic"
    elif "现金" in cred or "現金" in cred or any(k.lower() in combined_low for k in paper_merchants):
        receipt_type = "paper"
    elif "信用卡" in cred or "カード" in cred:
        receipt_type = "electronic"

    if learned_match and learned_match.get("receipt_type"):
        receipt_type = learned_match["receipt_type"]

    if amount == 0:
        has_receipt = "無"
        receipt_type = "none"

    return {
        "category": category,
        "payee": payee,
        "remarks": remarks,
        "has_receipt": has_receipt,
        "receipt_type": receipt_type,
        "confidence": confidence,
        "match_reason": match_reason,
        "change_notes": {
            "category": match_reason,
            "payee": payee_note,
            "remarks": remarks_note,
            "receipt_type": f"元(贷方): {cred}" if cred else "",
        },
    }
