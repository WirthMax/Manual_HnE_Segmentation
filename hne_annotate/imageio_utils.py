"""Image listing, display conversion and label-mask I/O.

Masks are stored cellpose-style: a single-channel 16-bit PNG where 0 is
background and 1..n are the individual cells (instances).
"""

from __future__ import annotations

import io
import os
import re
from pathlib import Path

import numpy as np
from PIL import Image, PngImagePlugin

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".webp"}
# Files that look like segmentation outputs rather than raw images.
EXCLUDE_STEM_SUFFIXES = ("_masks", "_cp_masks", "_flows", "_outlines", "_cp_outlines", "_seg")
MASK_DIRNAME = "masks"
MAX_LABEL = 65535


def natural_key(name: str):
    return [int(t) if t.isdigit() else t for t in re.split(r"(\d+)", name.lower())]


def list_images(folder: Path, mask_suffix: str = "_masks") -> list[str]:
    """Return image filenames (top level of ``folder`` only), naturally sorted."""
    excl = set(EXCLUDE_STEM_SUFFIXES)
    if mask_suffix:
        excl.add(mask_suffix)
    names = []
    with os.scandir(folder) as it:
        for entry in it:
            if not entry.is_file() or entry.name.startswith("."):
                continue
            stem, ext = os.path.splitext(entry.name)
            if ext.lower() not in IMAGE_EXTS:
                continue
            if any(stem.endswith(s) for s in excl):
                continue
            names.append(entry.name)
    names.sort(key=natural_key)
    return names


def mask_path_for(folder: Path, image_name: str, mask_suffix: str = "_masks") -> Path:
    stem = os.path.splitext(image_name)[0]
    return folder / MASK_DIRNAME / f"{stem}{mask_suffix}.png"


# --------------------------------------------------------------------------- #
# Image -> browser displayable bytes
# --------------------------------------------------------------------------- #

_FAST_MODES = {"RGB", "RGBA", "L", "LA", "P"}


def _fast_path(path: Path):
    """If the file can be shown by the browser as-is, return (bytes, ctype, w, h)."""
    if path.suffix.lower() not in (".png", ".jpg", ".jpeg"):
        return None
    try:
        with Image.open(path) as im:
            fmt, mode, size = im.format, im.mode, im.size
            orientation = 1
            if fmt == "JPEG":
                orientation = im.getexif().get(0x0112, 1)
    except Exception:
        return None
    # EXIF-rotated JPEGs would be auto-rotated by the browser but not by numpy-based
    # readers, so the mask would not line up -> convert those instead.
    if fmt not in ("PNG", "JPEG") or mode not in _FAST_MODES or orientation != 1:
        return None
    ctype = "image/png" if fmt == "PNG" else "image/jpeg"
    return path.read_bytes(), ctype, size[0], size[1]


def load_array(path: Path) -> np.ndarray:
    """Read an image file into a numpy array (pixel order as stored, no EXIF rotation)."""
    if path.suffix.lower() in (".tif", ".tiff"):
        try:
            import tifffile

            return np.asarray(tifffile.imread(str(path)))
        except Exception:
            pass  # fall back to Pillow (e.g. missing imagecodecs for a compression)
    with Image.open(path) as im:
        if im.mode in ("P", "CMYK", "YCbCr", "LAB", "HSV"):
            im = im.convert("RGBA" if "transparency" in im.info else "RGB")
        elif im.mode == "1":
            im = im.convert("L")
        return np.asarray(im)


def to_display_uint8(arr: np.ndarray) -> np.ndarray:
    """Convert an arbitrary image array to uint8 (H, W) or (H, W, 3/4) for display."""
    arr = np.asarray(arr)
    arr = np.squeeze(arr)
    # Reduce leading stack dimensions (pages / z / t) by taking the first plane.
    while arr.ndim > 3:
        arr = arr[0]
    if arr.ndim == 3:
        if arr.shape[-1] <= 4 < arr.shape[0]:
            pass  # HWC
        elif arr.shape[0] <= 4 < arr.shape[-1]:
            arr = np.moveaxis(arr, 0, -1)  # CHW -> HWC
        elif arr.shape[-1] <= 4:
            pass
        else:
            arr = arr[0]  # e.g. (Z, H, W) with Z > 4
    if arr.ndim == 3:
        c = arr.shape[-1]
        if c == 1:
            arr = arr[..., 0]
        elif c == 2:
            arr = np.concatenate([arr, np.zeros_like(arr[..., :1])], axis=-1)
        elif c == 4 and arr.dtype != np.uint8:
            arr = arr[..., :3]
    if arr.ndim not in (2, 3):
        raise ValueError(f"Unsupported image shape {arr.shape}")

    if arr.dtype == np.uint8:
        return np.ascontiguousarray(arr)
    if arr.dtype == bool:
        return arr.astype(np.uint8) * 255
    if np.issubdtype(arr.dtype, np.integer) and arr.size and arr.min() >= 0 and arr.max() <= 255:
        return arr.astype(np.uint8)

    a = arr.astype(np.float32)
    if not np.isfinite(a).all():
        a = np.nan_to_num(a, nan=0.0, posinf=0.0, neginf=0.0)
    step = max(1, int(np.sqrt(a.shape[0] * a.shape[1] / 1e6)))
    sample = a[::step, ::step]
    lo, hi = np.percentile(sample, (0.5, 99.5))
    if hi <= lo:
        lo, hi = float(a.min()), float(a.max())
    if hi <= lo:
        return np.zeros(a.shape, np.uint8)
    out = (a - lo) * (255.0 / (hi - lo))
    np.clip(out, 0, 255, out=out)
    return out.astype(np.uint8)


def encode_png(arr8: np.ndarray, compress_level: int = 1) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(arr8).save(buf, format="PNG", compress_level=compress_level)
    return buf.getvalue()


def display_bytes(path: Path):
    """Return (bytes, content_type, width, height) suitable for an <img>/ImageBitmap."""
    fast = _fast_path(path)
    if fast is not None:
        return fast
    arr8 = to_display_uint8(load_array(path))
    return encode_png(arr8), "image/png", arr8.shape[1], arr8.shape[0]


# --------------------------------------------------------------------------- #
# Masks
# --------------------------------------------------------------------------- #

class MaskError(Exception):
    pass


def read_mask(path: Path) -> np.ndarray:
    """Read a label mask PNG into a uint16 (H, W) array."""
    with Image.open(path) as im:
        arr = np.asarray(im)
    if arr.ndim != 2:
        raise MaskError(f"{path.name} is not a single-channel label image (shape {arr.shape})")
    if arr.size and (arr.min() < 0 or arr.max() > MAX_LABEL):
        raise MaskError(f"{path.name} has label values outside 0..{MAX_LABEL}")
    return arr.astype(np.uint16, copy=False)


def mask_size(path: Path):
    with Image.open(path) as im:
        return im.size


def relabel_sequential(labels: np.ndarray):
    """Map the present non-zero ids to 1..n (keeping their order). Returns (labels, n)."""
    labels = np.asarray(labels, dtype=np.uint16)
    counts = np.bincount(labels.ravel(), minlength=MAX_LABEL + 1)
    present = counts > 0
    present[0] = False
    n = int(present.sum())
    lut = np.zeros(MAX_LABEL + 1, np.uint16)
    lut[present] = np.arange(1, n + 1, dtype=np.uint16)
    if n and np.array_equal(np.flatnonzero(present), np.arange(1, n + 1)):
        return labels, n  # already sequential
    return lut[labels], n


def write_mask(path: Path, labels: np.ndarray) -> int:
    """Relabel to 1..n and atomically write a 16-bit PNG. Returns the number of cells."""
    labels, n = relabel_sequential(labels)
    path.parent.mkdir(parents=True, exist_ok=True)
    info = PngImagePlugin.PngInfo()
    info.add_text("n_cells", str(n))
    info.add_text("software", "hne-annotate")
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    try:
        Image.fromarray(np.ascontiguousarray(labels, dtype=np.uint16)).save(
            tmp, format="PNG", compress_level=3, pnginfo=info
        )
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink()
    return n


def count_cells(path: Path) -> int:
    """Number of cells in a mask file; uses the n_cells PNG text chunk when present."""
    with Image.open(path) as im:
        txt = im.info.get("n_cells")
        if txt is not None:
            try:
                return int(txt)
            except ValueError:
                pass
        arr = np.asarray(im)
    if arr.ndim != 2:
        return 0
    return int(np.count_nonzero(np.bincount(arr.ravel().astype(np.int64))[1:]))
