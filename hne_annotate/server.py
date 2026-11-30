"""Tiny HTTP server for the annotator (standard library only + numpy/pillow/tifffile).

Run:  hne-annotate /path/to/image/folder   (or: python -m hne_annotate /path/...)
"""

from __future__ import annotations

import argparse
import getpass
import gzip
import json
import os
import socket
import sys
import threading
import time
import traceback
import webbrowser
from collections import OrderedDict
from concurrent.futures import Future, ThreadPoolExecutor
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

import numpy as np

from . import __version__
from . import imageio_utils as iou

STATIC_DIR = Path(__file__).parent / "static"
STATIC_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
}
MAX_BODY = 1 << 30


class HttpError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


class Annotator:
    """Folder state, display-image cache and mask persistence."""

    def __init__(self, folder: Path, mask_suffix: str = "_masks", cache_size: int = 8):
        self.folder = folder.resolve()
        self.mask_suffix = mask_suffix
        self.cache_size = cache_size
        self._cache: OrderedDict[str, tuple] = OrderedDict()
        self._inflight: dict[str, Future] = {}
        self._lock = threading.Lock()
        self._mask_locks: dict[str, threading.Lock] = {}
        self._ncell_cache: dict[str, tuple] = {}
        self._pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="prefetch")

    # ----------------------------------------------------------------- listing
    def images(self) -> list[str]:
        return iou.list_images(self.folder, self.mask_suffix)

    def resolve(self, name: str) -> Path:
        if not name or "/" in name or "\\" in name or name in (".", ".."):
            raise HttpError(400, "invalid image name")
        path = self.folder / name
        if not path.is_file() or path.suffix.lower() not in iou.IMAGE_EXTS:
            raise HttpError(404, f"image not found: {name}")
        return path

    def mask_path(self, name: str) -> Path:
        return iou.mask_path_for(self.folder, name, self.mask_suffix)

    def n_cells(self, name: str):
        mp = self.mask_path(name)
        try:
            st = mp.stat()
        except FileNotFoundError:
            return None
        key = (st.st_mtime_ns, st.st_size)
        cached = self._ncell_cache.get(name)
        if cached and cached[0] == key:
            return cached[1]
        try:
            n = iou.count_cells(mp)
        except Exception:
            n = None
        self._ncell_cache[name] = (key, n)
        return n

    def listing(self) -> dict:
        names = self.images()
        entries = []
        for name in names:
            n = self.n_cells(name)
            entries.append({"name": name, "has_mask": n is not None, "n_cells": n})
        return {
            "folder": str(self.folder),
            "mask_dir": str(self.folder / iou.MASK_DIRNAME),
            "mask_suffix": self.mask_suffix,
            "version": __version__,
            "images": entries,
        }

    # ----------------------------------------------------------- display cache
    def display(self, name: str):
        """(bytes, ctype, w, h, etag) for an image, converted once and cached."""
        path = self.resolve(name)
        st = path.stat()
        key = (st.st_mtime_ns, st.st_size)
        with self._lock:
            hit = self._cache.get(name)
            if hit and hit[0] == key:
                self._cache.move_to_end(name)
                return hit[1]
            fut = self._inflight.get(name)
            owner = fut is None
            if owner:
                fut = Future()
                self._inflight[name] = fut
        if not owner:
            return fut.result()
        try:
            data, ctype, w, h = iou.display_bytes(path)
            value = (data, ctype, w, h, f'"{key[0]:x}-{key[1]:x}"')
            with self._lock:
                self._cache[name] = (key, value)
                self._cache.move_to_end(name)
                while len(self._cache) > self.cache_size:
                    self._cache.popitem(last=False)
            fut.set_result(value)
            return value
        except BaseException as exc:
            fut.set_exception(exc)
            raise
        finally:
            with self._lock:
                self._inflight.pop(name, None)

    def prefetch_neighbors(self, name: str):
        names = self.images()
        try:
            i = names.index(name)
        except ValueError:
            return
        for j in (i + 1, i - 1, i + 2):
            if 0 <= j < len(names):
                self._pool.submit(self._safe_display, names[j])

    def _safe_display(self, name: str):
        try:
            self.display(name)
        except Exception:
            pass

    # ------------------------------------------------------------------- masks
    def _mask_lock(self, name: str) -> threading.Lock:
        with self._lock:
            return self._mask_locks.setdefault(name, threading.Lock())

    def load_mask(self, name: str):
        """Returns (uint16 array, w, h) or None when no mask exists yet."""
        self.resolve(name)
        mp = self.mask_path(name)
        if not mp.exists():
            return None
        _, _, w, h, _ = self.display(name)
        with self._mask_lock(name):
            try:
                arr = iou.read_mask(mp)
            except iou.MaskError as exc:
                raise HttpError(409, str(exc))
        if arr.shape != (h, w):
            raise HttpError(
                409,
                f"{mp.name} has shape {arr.shape[1]}x{arr.shape[0]} but the image is {w}x{h}. "
                "Refusing to load it (and it will not be overwritten).",
            )
        return arr, w, h

    def save_mask(self, name: str, body: bytes, w: int, h: int) -> int:
        self.resolve(name)
        _, _, iw, ih, _ = self.display(name)
        if (w, h) != (iw, ih):
            raise HttpError(400, f"mask size {w}x{h} does not match image {iw}x{ih}")
        if body[:2] == b"\x1f\x8b":
            body = gzip.decompress(body)
        if len(body) != w * h * 2:
            raise HttpError(400, f"expected {w * h * 2} bytes of uint16 labels, got {len(body)}")
        labels = np.frombuffer(body, dtype="<u2").reshape(h, w)
        mp = self.mask_path(name)
        with self._mask_lock(name):
            if mp.exists():
                try:
                    mw, mh = iou.mask_size(mp)
                except Exception:
                    mw, mh = None, None
                if (mw, mh) != (w, h):
                    raise HttpError(409, f"existing {mp.name} does not match the image size; not overwriting")
            n = iou.write_mask(mp, labels)
        self._ncell_cache.pop(name, None)
        return n


def make_handler(app: Annotator, verbose: bool = False):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = f"hne-annotate/{__version__}"

        def log_message(self, fmt, *args):
            if verbose:
                sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

        # -------------------------------------------------------------- utils
        def _send(self, status: int, body: bytes, ctype: str, headers: dict | None = None):
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            for k, v in (headers or {}).items():
                self.send_header(k, str(v))
            self.end_headers()
            if self.command != "HEAD" and body:
                self.wfile.write(body)

        def _json(self, obj, status: int = 200):
            self._send(status, json.dumps(obj).encode(), "application/json", {"Cache-Control": "no-store"})

        def _error(self, status: int, message: str):
            self._json({"error": message}, status)

        def _route(self, method: str):
            parts = urlsplit(self.path)
            path = parts.path
            try:
                if method == "GET":
                    self._get(path)
                elif method == "PUT":
                    self._put(path)
                else:
                    raise HttpError(405, "method not allowed")
            except HttpError as exc:
                self._error(exc.status, exc.message)
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception as exc:  # pragma: no cover - unexpected
                traceback.print_exc()
                try:
                    self._error(500, f"{type(exc).__name__}: {exc}")
                except Exception:
                    pass

        def do_GET(self):
            self._route("GET")

        def do_HEAD(self):
            self._route("GET")

        def do_PUT(self):
            self._route("PUT")

        # ------------------------------------------------------------- routes
        def _get(self, path: str):
            if path in ("/", "/index.html"):
                return self._static("index.html")
            if path.startswith("/static/"):
                return self._static(path[len("/static/"):])
            if path == "/api/images":
                return self._json(app.listing())
            if path.startswith("/api/image/"):
                name = unquote(path[len("/api/image/"):])
                data, ctype, w, h, etag = app.display(name)
                app.prefetch_neighbors(name)
                headers = {"ETag": etag, "Cache-Control": "no-cache", "X-Width": w, "X-Height": h}
                if self.headers.get("If-None-Match") == etag:
                    self.send_response(304)
                    for k, v in headers.items():
                        self.send_header(k, str(v))
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                return self._send(200, data, ctype, headers)
            if path.startswith("/api/mask/"):
                name = unquote(path[len("/api/mask/"):])
                res = app.load_mask(name)
                if res is None:
                    self.send_response(204)
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                arr, w, h = res
                body = gzip.compress(arr.astype("<u2", copy=False).tobytes(), compresslevel=1)
                return self._send(
                    200,
                    body,
                    "application/octet-stream",
                    {
                        "Content-Encoding": "gzip",
                        "Cache-Control": "no-store",
                        "X-Width": w,
                        "X-Height": h,
                    },
                )
            raise HttpError(404, "not found")

        def _put(self, path: str):
            if not path.startswith("/api/mask/"):
                raise HttpError(404, "not found")
            name = unquote(path[len("/api/mask/"):])
            try:
                length = int(self.headers.get("Content-Length", ""))
                w = int(self.headers.get("X-Width", ""))
                h = int(self.headers.get("X-Height", ""))
            except ValueError:
                raise HttpError(400, "Content-Length, X-Width and X-Height headers are required")
            if length <= 0 or length > MAX_BODY:
                raise HttpError(413, "bad body size")
            body = self.rfile.read(length)
            t0 = time.perf_counter()
            n = app.save_mask(name, body, w, h)
            if verbose:
                sys.stderr.write(f"saved {name}: {n} cells ({(time.perf_counter() - t0) * 1e3:.0f} ms)\n")
            self._json({"ok": True, "n_cells": n, "mask": str(app.mask_path(name).relative_to(app.folder))})

        def _static(self, rel: str):
            name = Path(unquote(rel)).name
            fp = STATIC_DIR / name
            if name != unquote(rel) or not fp.is_file():
                raise HttpError(404, "not found")
            ctype = STATIC_TYPES.get(fp.suffix, "application/octet-stream")
            self._send(200, fp.read_bytes(), ctype, {"Cache-Control": "no-cache"})

    return Handler


def _bind(host: str, port: int, handler, tries: int = 20):
    last = None
    for p in range(port, port + tries):
        try:
            srv = ThreadingHTTPServer((host, p), handler)
            srv.daemon_threads = True
            return srv, p
        except OSError as exc:
            last = exc
    raise SystemExit(f"Could not bind to {host}:{port}-{port + tries - 1}: {last}")


def _has_local_display() -> bool:
    if sys.platform in ("darwin", "win32"):
        return True
    return bool(os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"))


def main(argv=None):
    ap = argparse.ArgumentParser(
        prog="hne-annotate",
        description="Browser-based instance segmentation annotator. Masks are saved as "
        "16-bit label PNGs (0 = background, 1..n = cells) in <folder>/masks/.",
    )
    ap.add_argument("folder", type=Path, help="folder with the images to annotate")
    ap.add_argument("--port", type=int, default=8765, help="port (default 8765; next free one is used if taken)")
    ap.add_argument("--host", default="127.0.0.1", help="interface to bind (default 127.0.0.1 = local/SSH-tunnel only)")
    ap.add_argument("--suffix", default="_masks", help='mask filename suffix: masks/<stem><suffix>.png (default "_masks")')
    ap.add_argument("--no-browser", action="store_true", help="do not try to open a browser")
    ap.add_argument("--verbose", "-v", action="store_true", help="log every request")
    args = ap.parse_args(argv)

    folder = args.folder.expanduser()
    if not folder.is_dir():
        raise SystemExit(f"Not a folder: {folder}")
    app = Annotator(folder, mask_suffix=args.suffix)
    names = app.images()

    stems: dict[str, str] = {}
    for n in names:
        s = os.path.splitext(n)[0]
        if s in stems:
            print(f"WARNING: {stems[s]} and {n} share the stem '{s}' and would write the same mask file.")
        stems[s] = n

    srv, port = _bind(args.host, args.port, make_handler(app, args.verbose))
    url = f"http://localhost:{port}"
    print(f"hne-annotate {__version__}")
    print(f"  folder : {app.folder}  ({len(names)} images)")
    print(f"  masks  : {app.folder / iou.MASK_DIRNAME}/<name>{args.suffix}.png")
    print(f"  open   : {url}")
    if args.host not in ("127.0.0.1", "localhost"):
        print(f"  WARNING: listening on {args.host}; anyone who can reach this port can edit masks.")
    if os.environ.get("SSH_CONNECTION") or not _has_local_display():
        print(
            f"  remote : on your own computer run  ssh -L {port}:localhost:{port} "
            f"{getpass.getuser()}@{socket.gethostname()}  and open {url}\n"
            "           (VS Code Remote-SSH forwards the port automatically)"
        )
    print("Press Ctrl+C to stop.", flush=True)

    if not args.no_browser and _has_local_display() and not os.environ.get("SSH_CONNECTION"):
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
