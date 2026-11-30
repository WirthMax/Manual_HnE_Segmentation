import numpy as np
import pytest
import tifffile
from PIL import Image

from hne_annotate import imageio_utils as iou


def test_relabel_sequential_contiguous():
    a = np.zeros((10, 10), np.uint16)
    a[0, 0] = 7
    a[1, 1] = 300
    a[2, 2] = 7
    a[5, 5] = 65535
    out, n = iou.relabel_sequential(a)
    assert n == 3
    assert out.dtype == np.uint16
    assert sorted(np.unique(out).tolist()) == [0, 1, 2, 3]
    # order of ids is preserved
    assert out[0, 0] == 1 and out[2, 2] == 1 and out[1, 1] == 2 and out[5, 5] == 3


def test_relabel_empty():
    out, n = iou.relabel_sequential(np.zeros((4, 4), np.uint16))
    assert n == 0 and not out.any()


def test_mask_roundtrip_16bit(tmp_path):
    rng = np.random.default_rng(0)
    a = np.zeros((64, 80), np.uint16)
    ids = rng.permutation(np.arange(1, 1001))
    a.ravel()[: ids.size] = ids  # 1000 labels -> needs > 8 bit
    p = tmp_path / "masks" / "img_masks.png"
    n = iou.write_mask(p, a)
    assert n == 1000
    with Image.open(p) as im:
        assert im.mode.startswith("I")  # 16-bit grayscale
        assert im.info.get("n_cells") == "1000"
    back = iou.read_mask(p)
    assert back.dtype == np.uint16 and back.shape == a.shape
    assert back.max() == 1000
    np.testing.assert_array_equal(back, a)  # already sequential -> unchanged
    assert iou.count_cells(p) == 1000
    assert not list(p.parent.glob(".*tmp"))


def test_count_cells_without_text_chunk(tmp_path):
    a = np.zeros((20, 20), np.uint16)
    a[:5, :5] = 3
    a[10:, 10:] = 900
    p = tmp_path / "foreign.png"
    Image.fromarray(a).save(p)
    assert iou.count_cells(p) == 2


def test_list_images_filters_and_sorts(tmp_path):
    for name in ["img10.png", "img2.png", "img1.tif", "img1_masks.png", "x_cp_masks.png",
                 "y_flows.tif", "notes.txt", ".hidden.png"]:
        (tmp_path / name).write_bytes(b"")
    (tmp_path / "masks").mkdir()
    (tmp_path / "masks" / "img2_masks.png").write_bytes(b"")
    assert iou.list_images(tmp_path) == ["img1.tif", "img2.png", "img10.png"]


def test_mask_path(tmp_path):
    assert iou.mask_path_for(tmp_path, "a.b.tif") == tmp_path / "masks" / "a.b_masks.png"
    assert iou.mask_path_for(tmp_path, "a.tif", "") == tmp_path / "masks" / "a.png"


@pytest.mark.parametrize(
    "arr, shape",
    [
        (np.random.default_rng(1).integers(0, 65535, (3, 40, 50), dtype=np.uint16), (40, 50, 3)),  # CHW uint16
        (np.random.default_rng(2).integers(0, 255, (40, 50, 4), dtype=np.uint8), (40, 50, 4)),  # RGBA uint8
        (np.random.default_rng(3).random((40, 50)).astype(np.float32), (40, 50)),  # float gray
        (np.random.default_rng(4).integers(0, 4000, (2, 40, 50), dtype=np.uint16), (40, 50, 3)),  # 2 channels
        (np.random.default_rng(5).integers(0, 255, (1, 40, 50, 3), dtype=np.uint8), (40, 50, 3)),  # leading 1
        (np.random.default_rng(6).integers(0, 255, (7, 40, 50), dtype=np.uint16), (40, 50)),  # z-stack
    ],
)
def test_to_display_uint8(arr, shape):
    out = iou.to_display_uint8(arr)
    assert out.dtype == np.uint8
    assert out.shape == shape


def test_display_bytes_tiff_and_fast_path(tmp_path):
    rgb16 = np.random.default_rng(0).integers(0, 65535, (3, 30, 40), dtype=np.uint16)
    tp = tmp_path / "a.tif"
    tifffile.imwrite(tp, rgb16, photometric="minisblack")
    data, ctype, w, h = iou.display_bytes(tp)
    assert ctype == "image/png" and (w, h) == (40, 30)
    import io

    with Image.open(io.BytesIO(data)) as im:
        assert im.size == (40, 30) and im.mode == "RGB"

    pp = tmp_path / "b.png"
    Image.fromarray(np.zeros((30, 40, 3), np.uint8)).save(pp)
    data, ctype, w, h = iou.display_bytes(pp)
    assert data == pp.read_bytes()  # served as-is
    assert (w, h) == (40, 30)

    # 16-bit grayscale PNG is converted (contrast stretched), not passed through
    gp = tmp_path / "c.png"
    Image.fromarray(np.arange(1200, dtype=np.uint16).reshape(30, 40)).save(gp)
    data, ctype, w, h = iou.display_bytes(gp)
    assert data != gp.read_bytes() and (w, h) == (40, 30)


def test_read_mask_rejects_rgb(tmp_path):
    p = tmp_path / "rgb.png"
    Image.fromarray(np.zeros((5, 5, 3), np.uint8)).save(p)
    with pytest.raises(iou.MaskError):
        iou.read_mask(p)
