from __future__ import annotations

import base64
import hashlib
import io
import shutil
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

import pypdfium2 as pdfium
from PIL import Image, ImageChops, ImageOps

from app.config import UPLOADS_DIR

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}
RECEIPT_EXTENSIONS = IMAGE_EXTENSIONS | {".pdf"}
MAX_PDF_PAGES = 5
ORIG_SUFFIX = ".orig.png"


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
        if p.is_file()
        and p.suffix.lower() in IMAGE_EXTENSIONS
        and not p.name.endswith(ORIG_SUFFIX)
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
                "has_original": _orig_path_for(p).is_file(),
                "url": f"/api/receipts/image?source=upload&name={p.name}&v={int(stat.st_mtime)}",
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


def _orig_path_for(active_path: Path) -> Path:
    return active_path.with_name(f"{active_path.stem}{ORIG_SUFFIX}")


def _detect_border_bg_color(rgb: Image.Image) -> tuple[int, int, int]:
    """Detect dominant margin background color from corners (white, dark, or light-gray)."""
    w, h = rgb.size
    sample_pts = [
        (0, 0),
        (w - 1, 0),
        (0, h - 1),
        (w - 1, h - 1),
        (w // 2, 0),
        (w // 2, h - 1),
        (0, h // 2),
        (w - 1, h // 2),
    ]
    pixels = [rgb.getpixel((max(0, min(w - 1, x)), max(0, min(h - 1, y)))) for x, y in sample_pts]
    # Pick median channel values across border samples
    rs = sorted(p[0] for p in pixels)
    gs = sorted(p[1] for p in pixels)
    bs = sorted(p[2] for p in pixels)
    mid = len(pixels) // 2
    return (rs[mid], gs[mid], bs[mid])


def auto_trim_pil_image(
    img: Image.Image,
    *,
    tolerance: int = 20,
    margin_ratio: float = 0.018,
    min_margin_px: int = 16,
) -> tuple[Image.Image, bool]:
    """Trim uniform outer margins (top/bottom/left/right) while preserving a clean breathing margin."""
    if img.mode == "RGBA":
        # Composite transparent areas onto white so alpha-padded PNGs trim cleanly
        bg_white = Image.new("RGB", img.size, (255, 255, 255))
        bg_white.paste(img, mask=img.split()[3])
        rgb = bg_white
    elif img.mode != "RGB":
        rgb = img.convert("RGB")
    else:
        rgb = img

    w, h = rgb.size
    if w < 32 or h < 32:
        return rgb, False

    bg_color = _detect_border_bg_color(rgb)
    diff = ImageChops.difference(rgb, Image.new("RGB", (w, h), bg_color)).convert("L")
    mask = diff.point(lambda p: 255 if p > tolerance else 0)
    bbox = mask.getbbox()
    if not bbox:
        return rgb, False

    left, top, right, bottom = bbox
    content_w = right - left
    content_h = bottom - top

    # Safety guard: avoid over-trimming to a tiny speck
    if content_w < max(24, int(w * 0.05)) or content_h < max(24, int(h * 0.05)):
        return rgb, False

    margin = max(min_margin_px, int(round(min(w, h) * margin_ratio)))
    crop_left = max(0, left - margin)
    crop_top = max(0, top - margin)
    crop_right = min(w, right + margin)
    crop_bottom = min(h, bottom + margin)

    # Skip crop if it barely removes anything (< 4px total change)
    if (crop_left <= 2 and crop_top <= 2 and crop_right >= w - 2 and crop_bottom >= h - 2):
        return rgb, False

    return rgb.crop((crop_left, crop_top, crop_right, crop_bottom)), True


def _build_receipt_item(
    out_path: Path,
    display_name: str,
    width: int,
    height: int,
    is_pdf: bool = False,
    page: int = 1,
    total_pages: int = 1,
    auto_trimmed: bool = False,
) -> dict[str, Any]:
    ts = int(time.time() * 1000)
    return {
        "id": f"upload::{out_path.name}",
        "source": "upload",
        "filename": display_name,
        "stored_name": out_path.name,
        "width": width,
        "height": height,
        "size_bytes": out_path.stat().st_size,
        "is_pdf": is_pdf,
        "page": page,
        "total_pages": total_pages,
        "has_original": _orig_path_for(out_path).is_file(),
        "auto_trimmed": auto_trimmed,
        "url": f"/api/receipts/image?source=upload&name={out_path.name}&v={ts}",
    }


def _save_with_original_and_autotrim(pil_img: Image.Image, out_path: Path) -> tuple[int, int, bool]:
    """Save full original backup (.orig.png) and auto-trimmed active image (.png)."""
    if pil_img.mode not in ("RGB", "RGBA"):
        pil_img = pil_img.convert("RGB")
    orig_path = _orig_path_for(out_path)
    pil_img.save(orig_path, format="PNG")

    trimmed_img, did_trim = auto_trim_pil_image(pil_img)
    trimmed_img.save(out_path, format="PNG")
    w, h = trimmed_img.size
    return w, h, did_trim


def find_cached_cloud_receipts(cache_key: str, display_name: str, is_pdf: bool = False) -> list[dict[str, Any]]:
    """Return already-cached upload PNG(s) for a OneDrive file (keyed by remote_path + modified_at)."""
    if not cache_key:
        return []
    ensure_uploads_dir()
    digest = hashlib.sha1(cache_key.encode("utf-8")).hexdigest()[:14]
    prefix = f"odcache2_{digest}_"
    matches = sorted(
        p for p in UPLOADS_DIR.glob(f"{prefix}*.png") if not p.name.endswith(ORIG_SUFFIX)
    )
    if not matches:
        return []

    total = len(matches)
    items: list[dict[str, Any]] = []
    for idx, p in enumerate(matches, start=1):
        try:
            with Image.open(p) as im:
                w, h = im.size
        except Exception:
            continue
        label = f"{display_name} (p{idx}/{total})" if is_pdf and total > 1 else display_name
        items.append(_build_receipt_item(p, label, w, h, is_pdf=is_pdf, page=idx, total_pages=total))
    return items


def save_uploaded_receipt(filename: str, content: bytes, cache_key: str = "") -> list[dict[str, Any]]:
    """Save an uploaded image or PDF receipt with full original backup + automatic margin trimming."""
    ensure_uploads_dir()
    ext = Path(filename).suffix.lower()
    is_pdf = ext == ".pdf"

    if cache_key:
        cached = find_cached_cloud_receipts(cache_key, filename, is_pdf=is_pdf)
        if cached:
            return cached

    stem = Path(filename).stem[:32]
    safe_stem = "".join(c if c.isalnum() or c in ("-", "_") else "_" for c in stem) or "receipt"

    if cache_key:
        digest = hashlib.sha1(cache_key.encode("utf-8")).hexdigest()[:14]
        base_prefix = f"odcache2_{digest}"
    else:
        base_prefix = f"{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:6]}_{safe_stem}"

    if is_pdf:
        pdf = pdfium.PdfDocument(content)
        try:
            total_pages = min(len(pdf), MAX_PDF_PAGES)
            if total_pages == 0:
                raise ValueError("PDF にページが含まれていません")
            results: list[dict[str, Any]] = []
            for p_idx in range(total_pages):
                page = pdf[p_idx]
                bitmap = page.render(scale=2.2)
                pil_img = bitmap.to_pil()
                out_name = f"{base_prefix}_p{p_idx + 1}.png"
                out_path = UPLOADS_DIR / out_name
                w, h, did_trim = _save_with_original_and_autotrim(pil_img, out_path)
                label = f"{filename} (p{p_idx + 1}/{total_pages})" if total_pages > 1 else filename
                results.append(
                    _build_receipt_item(
                        out_path,
                        label,
                        w,
                        h,
                        is_pdf=True,
                        page=p_idx + 1,
                        total_pages=total_pages,
                        auto_trimmed=did_trim,
                    )
                )
            return results
        finally:
            pdf.close()

    with Image.open(io.BytesIO(content)) as img:
        img = ImageOps.exif_transpose(img)
        out_name = f"{base_prefix}_p1.png"
        out_path = UPLOADS_DIR / out_name
        w, h, did_trim = _save_with_original_and_autotrim(img, out_path)

    return [
        _build_receipt_item(
            out_path,
            filename,
            w,
            h,
            is_pdf=False,
            page=1,
            total_pages=1,
            auto_trimmed=did_trim,
        )
    ]


def restore_original_receipt(image_id: str, screenshot_dir: str = "") -> dict[str, Any]:
    """Restore the untrimmed full original image in-place so existing links update automatically."""
    active_path = resolve_receipt_id(image_id, screenshot_dir)
    orig_path = _orig_path_for(active_path)
    if not orig_path.is_file():
        raise FileNotFoundError("元画像のバックアップが見つかりません（旧キャッシュの場合は再読込をお試しください）")
    shutil.copyfile(orig_path, active_path)
    with Image.open(active_path) as im:
        w, h = im.size
    return _build_receipt_item(active_path, active_path.name, w, h, auto_trimmed=False)


def re_auto_trim_receipt(image_id: str, screenshot_dir: str = "", tolerance: int = 20) -> dict[str, Any]:
    """Re-run automatic margin trimming from the full original (or current image if no backup)."""
    active_path = resolve_receipt_id(image_id, screenshot_dir)
    orig_path = _orig_path_for(active_path)
    src_path = orig_path if orig_path.is_file() else active_path
    with Image.open(src_path) as im:
        im = ImageOps.exif_transpose(im)
        if not orig_path.is_file():
            im.save(orig_path, format="PNG")
        trimmed, did_trim = auto_trim_pil_image(im, tolerance=tolerance)
        trimmed.save(active_path, format="PNG")
        w, h = trimmed.size
    return _build_receipt_item(active_path, active_path.name, w, h, auto_trimmed=did_trim)


def save_uploaded_image(filename: str, content: bytes) -> dict[str, Any]:
    """Validate, normalize EXIF orientation, and store an uploaded image/PDF in data/uploads/."""
    items = save_uploaded_receipt(filename, content)
    return items[0]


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

        # Preserve full original backup so "全体に戻す" works even after manual cropping
        parent_orig = _orig_path_for(src_path)
        shutil.copyfile(parent_orig if parent_orig.is_file() else src_path, _orig_path_for(out_path))

    return _build_receipt_item(out_path, out_name, cw, ch, auto_trimmed=False)


def save_data_url_image(data_url: str, filename: str = "pasted.png") -> dict[str, Any]:
    """Decode a base64 data URL (e.g., clipboard paste) and save to data/uploads/."""
    if "," in data_url:
        _, b64 = data_url.split(",", 1)
    else:
        b64 = data_url
    raw = base64.b64decode(b64)
    return save_uploaded_image(filename, raw)
