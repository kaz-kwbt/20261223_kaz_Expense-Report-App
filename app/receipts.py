from __future__ import annotations

import base64
import io
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

from app.config import UPLOADS_DIR

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}


def ensure_uploads_dir() -> Path:
    UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
    return UPLOADS_DIR


def list_folder_screenshots(screenshot_dir: str) -> list[dict[str, Any]]:
    """List image files in the configured OneDrive screenshot folder (read-only)."""
    if not screenshot_dir:
        return []
    folder = Path(screenshot_dir)
    if not folder.is_dir():
        return []

    files: list[Path] = [
        p
        for p in folder.iterdir()
        if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS and not p.name.startswith("~$")
    ]
    files.sort(key=lambda p: p.stat().st_mtime, reverse=True)

    results: list[dict[str, Any]] = []
    for p in files[:100]:
        stat = p.stat()
        results.append(
            {
                "id": f"folder::{p.name}",
                "source": "folder",
                "filename": p.name,
                "size_bytes": stat.st_size,
                "modified_at": datetime.fromtimestamp(stat.st_mtime).isoformat(timespec="seconds"),
                "url": f"/api/receipts/image?source=folder&name={p.name}",
            }
        )
    return results


def list_uploaded_receipts() -> list[dict[str, Any]]:
    ensure_uploads_dir()
    files = [
        p
        for p in UPLOADS_DIR.iterdir()
        if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS
    ]
    files.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    results: list[dict[str, Any]] = []
    for p in files[:100]:
        stat = p.stat()
        results.append(
            {
                "id": f"upload::{p.name}",
                "source": "upload",
                "filename": p.name,
                "size_bytes": stat.st_size,
                "modified_at": datetime.fromtimestamp(stat.st_mtime).isoformat(timespec="seconds"),
                "url": f"/api/receipts/image?source=upload&name={p.name}",
            }
        )
    return results


def resolve_receipt_path(source: str, name: str, screenshot_dir: str) -> Path:
    """Safely resolve an image path from either 'upload' or 'folder' without path traversal."""
    safe_name = Path(name).name
    if safe_name != name or ".." in name:
        raise ValueError("不正なファイル名です")

    if source == "upload":
        base = ensure_uploads_dir().resolve()
    elif source == "folder":
        if not screenshot_dir:
            raise FileNotFoundError("スクショフォルダが設定されていません")
        base = Path(screenshot_dir).resolve()
    else:
        raise ValueError(f"未対応のソース種別です: {source}")

    target = (base / safe_name).resolve()
    if base not in target.parents:
        raise ValueError("許可されていないパスです")
    if not target.is_file():
        raise FileNotFoundError(f"画像ファイルが見つかりません: {safe_name}")
    return target


def resolve_receipt_id(image_id: str, screenshot_dir: str) -> Path:
    if "::" not in image_id:
        raise ValueError(f"不正な画像IDです: {image_id}")
    source, name = image_id.split("::", 1)
    return resolve_receipt_path(source, name, screenshot_dir)


def save_uploaded_image(filename: str, content: bytes) -> dict[str, Any]:
    """Validate, normalize EXIF orientation, and store an uploaded image in data/uploads/."""
    ensure_uploads_dir()
    ext = Path(filename).suffix.lower()
    if ext not in IMAGE_EXTENSIONS:
        ext = ".png"

    with Image.open(io.BytesIO(content)) as img:
        img = ImageOps.exif_transpose(img)
        if img.mode not in ("RGB", "RGBA"):
            img = img.convert("RGB")
        stem = Path(filename).stem[:32]
        safe_stem = "".join(c if c.isalnum() or c in ("-", "_") else "_" for c in stem) or "receipt"
        out_name = f"{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:6]}_{safe_stem}.png"
        out_path = UPLOADS_DIR / out_name
        img.save(out_path, format="PNG")
        width, height = img.size

    return {
        "id": f"upload::{out_name}",
        "source": "upload",
        "filename": out_name,
        "width": width,
        "height": height,
        "size_bytes": out_path.stat().st_size,
        "url": f"/api/receipts/image?source=upload&name={out_name}",
    }


def save_cropped_image(
    *,
    source_image_id: str,
    screenshot_dir: str,
    crop_x: float,
    crop_y: float,
    crop_w: float,
    crop_h: float,
    normalized: bool = True,
) -> dict[str, Any]:
    """Crop an existing image without altering the original file, saving the cropped copy to data/uploads/."""
    src_path = resolve_receipt_id(source_image_id, screenshot_dir)
    ensure_uploads_dir()

    with Image.open(src_path) as img:
        img = ImageOps.exif_transpose(img)
        w, h = img.size
        if normalized:
            left = max(0, min(w - 1, int(round(crop_x * w))))
            top = max(0, min(h - 1, int(round(crop_y * h))))
            right = max(left + 1, min(w, int(round((crop_x + crop_w) * w))))
            bottom = max(top + 1, min(h, int(round((crop_y + crop_h) * h))))
        else:
            left = max(0, min(w - 1, int(round(crop_x))))
            top = max(0, min(h - 1, int(round(crop_y))))
            right = max(left + 1, min(w, int(round(crop_x + crop_w))))
            bottom = max(top + 1, min(h, int(round(crop_y + crop_h))))

        cropped = img.crop((left, top, right, bottom))
        out_name = f"crop_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:6]}.png"
        out_path = UPLOADS_DIR / out_name
        cropped.save(out_path, format="PNG")
        cw, ch = cropped.size

    return {
        "id": f"upload::{out_name}",
        "source": "upload",
        "filename": out_name,
        "width": cw,
        "height": ch,
        "size_bytes": out_path.stat().st_size,
        "url": f"/api/receipts/image?source=upload&name={out_name}",
    }


def save_data_url_image(data_url: str, filename: str = "pasted.png") -> dict[str, Any]:
    """Decode a base64 data URL (e.g., clipboard paste) and save to data/uploads/."""
    if "," in data_url:
        _, b64 = data_url.split(",", 1)
    else:
        b64 = data_url
    raw = base64.b64decode(b64)
    return save_uploaded_image(filename, raw)
