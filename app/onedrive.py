from __future__ import annotations

import threading
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx
import msal

from app.config import DATA_DIR

TOKEN_CACHE_PATH = DATA_DIR / "msal_token_cache.json"
GRAPH_BASE = "https://graph.microsoft.com/v1.0"
SCOPES = ["Files.ReadWrite", "User.Read"]
RECEIPT_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".pdf"}

_lock = threading.Lock()
_pending_flow: dict[str, Any] = {
    "active": False,
    "user_code": "",
    "verification_uri": "",
    "message": "",
    "last_error": "",
}


def _load_cache() -> msal.SerializableTokenCache:
    cache = msal.SerializableTokenCache()
    if TOKEN_CACHE_PATH.exists():
        try:
            cache.deserialize(TOKEN_CACHE_PATH.read_text(encoding="utf-8"))
        except Exception:
            pass
    return cache


def _save_cache(cache: msal.SerializableTokenCache) -> None:
    if cache.has_state_changed:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        TOKEN_CACHE_PATH.write_text(cache.serialize(), encoding="utf-8")


def _build_msal_app(client_id: str, tenant_id: str) -> tuple[msal.PublicClientApplication, msal.SerializableTokenCache]:
    cid = (client_id or "").strip()
    if not cid:
        raise ValueError("OneDrive Client ID が設定されていません。設定画面で入力してください。")
    tid = (tenant_id or "common").strip() or "common"
    cache = _load_cache()
    pca = msal.PublicClientApplication(
        client_id=cid,
        authority=f"https://login.microsoftonline.com/{tid}",
        token_cache=cache,
    )
    return pca, cache


def acquire_access_token_silent(client_id: str, tenant_id: str = "common") -> dict[str, Any] | None:
    with _lock:
        if not (client_id or "").strip():
            return None
        if not TOKEN_CACHE_PATH.exists():
            return None
        try:
            pca, cache = _build_msal_app(client_id, tenant_id)
            accounts = pca.get_accounts()
            if not accounts:
                return None
            result = pca.acquire_token_silent(SCOPES, account=accounts[0])
            _save_cache(cache)
            if result and "access_token" in result:
                return {
                    "access_token": result["access_token"],
                    "account": {
                        "username": accounts[0].get("username", ""),
                        "name": result.get("id_token_claims", {}).get("name", "")
                        or accounts[0].get("username", ""),
                    },
                }
        except Exception:
            return None
        return None


def get_auth_status(client_id: str, tenant_id: str = "common") -> dict[str, Any]:
    cid = (client_id or "").strip()
    if not cid:
        return {
            "configured": False,
            "signed_in": False,
            "pending_login": False,
            "account": None,
            "last_error": "",
        }
    token_info = acquire_access_token_silent(cid, tenant_id)
    if token_info:
        return {
            "configured": True,
            "signed_in": True,
            "pending_login": False,
            "account": token_info["account"],
            "last_error": "",
        }
    return {
        "configured": True,
        "signed_in": False,
        "pending_login": _pending_flow["active"],
        "user_code": _pending_flow["user_code"],
        "verification_uri": _pending_flow["verification_uri"],
        "message": _pending_flow["message"],
        "account": None,
        "last_error": _pending_flow["last_error"],
    }


def start_device_login(client_id: str, tenant_id: str = "common") -> dict[str, Any]:
    pca, cache = _build_msal_app(client_id, tenant_id)
    flow = pca.initiate_device_flow(scopes=SCOPES)
    if "user_code" not in flow:
        err_msg = flow.get("error_description") or flow.get("error") or "デバイスログインの開始に失敗しました"
        raise RuntimeError(err_msg)

    _pending_flow.update(
        {
            "active": True,
            "user_code": flow.get("user_code", ""),
            "verification_uri": flow.get("verification_uri", "https://microsoft.com/devicelogin"),
            "message": flow.get("message", ""),
            "last_error": "",
        }
    )

    def _poll_worker() -> None:
        try:
            res = pca.acquire_token_by_device_flow(flow)
            with _lock:
                _save_cache(cache)
            if "access_token" in res:
                _pending_flow.update({"active": False, "last_error": ""})
            else:
                _pending_flow.update(
                    {
                        "active": False,
                        "last_error": res.get("error_description") or res.get("error") or "サインインがキャンセルされました",
                    }
                )
        except Exception as exc:
            _pending_flow.update({"active": False, "last_error": str(exc)})

    threading.Thread(target=_poll_worker, daemon=True).start()
    return {
        "user_code": flow.get("user_code", ""),
        "verification_uri": flow.get("verification_uri", "https://microsoft.com/devicelogin"),
        "message": flow.get("message", ""),
        "expires_in": flow.get("expires_in", 900),
    }


def sign_out() -> None:
    with _lock:
        if TOKEN_CACHE_PATH.exists():
            TOKEN_CACHE_PATH.unlink()
        _pending_flow.update(
            {
                "active": False,
                "user_code": "",
                "verification_uri": "",
                "message": "",
                "last_error": "",
            }
        )


def _require_token(client_id: str, tenant_id: str = "common") -> str:
    info = acquire_access_token_silent(client_id, tenant_id)
    if not info:
        raise PermissionError("OneDrive にサインインしていません。先に「OneDrive にサインイン」を実行してください。")
    return info["access_token"]


def _encode_onedrive_path(remote_path: str) -> str:
    clean = (remote_path or "").strip().strip("/")
    return "/".join(quote(seg, safe="") for seg in clean.split("/") if seg)


def list_children(client_id: str, tenant_id: str, remote_path: str = "") -> dict[str, Any]:
    token = _require_token(client_id, tenant_id)
    clean_path = (remote_path or "").strip().strip("/")
    if clean_path:
        encoded = _encode_onedrive_path(clean_path)
        url = f"{GRAPH_BASE}/me/drive/root:/{encoded}:/children"
    else:
        url = f"{GRAPH_BASE}/me/drive/root/children"

    resp = httpx.get(
        url,
        headers={"Authorization": f"Bearer {token}"},
        params={"$top": 200, "$select": "id,name,size,lastModifiedDateTime,folder,file,webUrl"},
        timeout=20.0,
    )
    if resp.status_code == 404:
        raise FileNotFoundError(f"OneDrive フォルダが見つかりません: /{clean_path}")
    resp.raise_for_status()
    data = resp.json()

    entries: list[dict[str, Any]] = []
    for item in data.get("value", []):
        name = item.get("name", "")
        is_folder = "folder" in item
        full_path = f"{clean_path}/{name}" if clean_path else name
        entries.append(
            {
                "id": item.get("id", ""),
                "name": name,
                "path": full_path,
                "is_folder": is_folder,
                "size": item.get("size", 0),
                "last_modified": item.get("lastModifiedDateTime", ""),
                "web_url": item.get("webUrl", ""),
            }
        )

    entries.sort(key=lambda e: (0 if e["is_folder"] else 1, e["name"].lower()))
    parent_path = "/".join(clean_path.split("/")[:-1]) if "/" in clean_path else ""
    return {
        "current_path": clean_path,
        "parent_path": parent_path,
        "entries": entries,
    }


def download_file_bytes(client_id: str, tenant_id: str, remote_path: str) -> bytes:
    """Download a file from OneDrive strictly read-only into memory bytes."""
    token = _require_token(client_id, tenant_id)
    encoded = _encode_onedrive_path(remote_path)
    if not encoded:
        raise ValueError("OneDrive のファイルパスを指定してください")
    url = f"{GRAPH_BASE}/me/drive/root:/{encoded}:/content"
    resp = httpx.get(
        url,
        headers={"Authorization": f"Bearer {token}"},
        timeout=45.0,
        follow_redirects=True,
    )
    if resp.status_code == 404:
        raise FileNotFoundError(f"OneDrive にファイルが見つかりません: {remote_path}")
    resp.raise_for_status()
    return resp.content


def list_cloud_screenshots(client_id: str, tenant_id: str, folder_path: str) -> dict[str, Any]:
    token = _require_token(client_id, tenant_id)
    clean_path = (folder_path or "").strip().strip("/")
    if not clean_path:
        return {"folder": "", "folder_web_url": "", "images": []}
    encoded = _encode_onedrive_path(clean_path)

    # Fetch folder webUrl so user can open the OneDrive folder directly in Web OneDrive
    folder_web_url = ""
    try:
        meta_resp = httpx.get(
            f"{GRAPH_BASE}/me/drive/root:/{encoded}",
            headers={"Authorization": f"Bearer {token}"},
            params={"$select": "id,name,webUrl"},
            timeout=15.0,
        )
        if meta_resp.status_code == 200:
            folder_web_url = meta_resp.json().get("webUrl", "")
    except Exception:
        pass

    if not folder_web_url:
        try:
            root_resp = httpx.get(
                f"{GRAPH_BASE}/me/drive/root",
                headers={"Authorization": f"Bearer {token}"},
                params={"$select": "webUrl"},
                timeout=15.0,
            )
            if root_resp.status_code == 200:
                folder_web_url = root_resp.json().get("webUrl", "")
        except Exception:
            pass

    url = f"{GRAPH_BASE}/me/drive/root:/{encoded}:/children"
    resp = httpx.get(
        url,
        headers={"Authorization": f"Bearer {token}"},
        params={"$top": 200, "$expand": "thumbnails"},
        timeout=20.0,
    )
    if resp.status_code == 404:
        return {"folder": clean_path, "folder_web_url": folder_web_url, "images": []}
    resp.raise_for_status()

    results: list[dict[str, Any]] = []
    for item in resp.json().get("value", []):
        if "folder" in item:
            continue
        name = item.get("name", "")
        ext = Path(name).suffix.lower()
        if ext not in RECEIPT_EXTS:
            continue
        thumbs = item.get("thumbnails") or []
        thumb_url = ""
        if thumbs and isinstance(thumbs[0], dict):
            thumb_url = (thumbs[0].get("medium") or thumbs[0].get("small") or {}).get("url", "")
        full_path = f"{clean_path}/{name}"
        results.append(
            {
                "id": f"onedrive::{full_path}",
                "source": "onedrive",
                "filename": name,
                "remote_path": full_path,
                "is_pdf": ext == ".pdf",
                "size_bytes": item.get("size", 0),
                "modified_at": item.get("lastModifiedDateTime", ""),
                "thumbnail_url": thumb_url,
            }
        )
    results.sort(key=lambda r: r.get("modified_at", ""), reverse=True)
    return {
        "folder": clean_path,
        "folder_web_url": folder_web_url,
        "images": results,
    }


def resolve_non_overwriting_filename(
    client_id: str,
    tenant_id: str,
    remote_folder: str,
    base_filename: str,
) -> tuple[str, bool]:
    """Check actual files in the OneDrive destination folder and only add _2, _3 if base_filename exists there."""
    existing_lower: set[str] = set()
    try:
        listing = list_children(client_id, tenant_id, remote_folder)
        existing_lower = {
            e["name"].lower() for e in listing.get("entries", []) if not e.get("is_folder")
        }
    except FileNotFoundError:
        # Destination folder does not exist yet -> base_filename is guaranteed free
        return base_filename, False
    except Exception:
        # On transient list error, let Graph conflictBehavior=rename handle collisions safely
        return base_filename, False

    if base_filename.lower() not in existing_lower:
        return base_filename, False

    p = Path(base_filename)
    counter = 2
    while True:
        candidate = f"{p.stem}_{counter}{p.suffix}"
        if candidate.lower() not in existing_lower:
            return candidate, True
        counter += 1


def upload_file_bytes(
    client_id: str,
    tenant_id: str,
    remote_folder: str,
    filename: str,
    content: bytes,
) -> dict[str, Any]:
    """Upload a generated expense report to OneDrive without ever overwriting existing files."""
    token = _require_token(client_id, tenant_id)
    clean_folder = (remote_folder or "").strip().strip("/")
    remote_path = f"{clean_folder}/{filename}" if clean_folder else filename
    encoded = _encode_onedrive_path(remote_path)
    url = f"{GRAPH_BASE}/me/drive/root:/{encoded}:/content"

    resp = httpx.put(
        url,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        },
        params={"@microsoft.graph.conflictBehavior": "rename"},
        content=content,
        timeout=60.0,
    )
    resp.raise_for_status()
    data = resp.json()
    return {
        "name": data.get("name", filename),
        "web_url": data.get("webUrl", ""),
        "path": f"{clean_folder}/{data.get('name', filename)}" if clean_folder else data.get("name", filename),
        "uploaded_at": datetime.now().isoformat(timespec="seconds"),
    }
