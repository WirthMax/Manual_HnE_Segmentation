# Manual_HnE_Segmentation

`hne-annotate` is a fast, browser-based tool for drawing **instance segmentation masks** on H&E images.

- Point it at a folder of images and click through them.
- Draw, fix and delete cells.
- Every change is **saved automatically** as a cellpose-style label PNG: `0` is background and `1…n` are the individual cells.

It is a small Python server plus a web page, with no GUI toolkit and no build step. Drawing happens in your browser, so it stays responsive even when the images are on a remote server and you are connected over SSH.

## Install

You need Python ≥ 3.9 and three packages (`numpy`, `pillow`, `tifffile`):

```bash
pip install git+https://github.com/WirthMax/Manual_HnE_Segmentation
# or, from a clone of this repository:
pip install -e .
# optional: support for compressed TIFFs (LZW/JPEG/zstd…)
pip install imagecodecs
```

Or with conda, from a clone (includes `imagecodecs` and `pytest`):

```bash
conda env create -f environment.yml
conda activate hne-annotate
```

## Run

```bash
hne-annotate /path/to/image/folder
# equivalent: python -m hne_annotate /path/to/image/folder
```

Then open the URL it prints (default <http://localhost:8765>) in Chrome, Firefox, Edge or Safari.

**On a remote server (SSH):**
- **VS Code Remote-SSH:** VS Code forwards the port automatically. Just click the link.
- **Plain SSH:** start a tunnel from your own computer with `ssh -L 8765:localhost:8765 user@server`, then open <http://localhost:8765>.

By default the server only listens on `127.0.0.1`, so it can't be reached from the network except through your tunnel.

Options:

| Option | Meaning |
|---|---|
| `--port 8765` | Port. If it is taken, the next free one is used. |
| `--suffix _masks` | Mask filename suffix. The default gives `masks/<image-stem>_masks.png`; `--suffix ""` gives `masks/<image-stem>.png`. |
| `--host 0.0.0.0` | Listen on all interfaces. Only use this on a trusted network. |
| `--no-browser` | Don't try to open a browser. |
| `-v` | Log every request. |

## Output

```
my_folder/
  img_001.png
  img_002.tif
  masks/
    img_001_masks.png    # uint16, 0 = background, 1..n = cells
    img_002_masks.png
```

- **Format:** masks are single-channel **16-bit PNGs** the same size as the image. Cells are renumbered to `1..n` without gaps every time the mask is saved.
- **Saving:** writes are atomic (temp file, then rename), so an interrupted save never leaves a broken mask.
- **Loading:** opening an image loads its mask automatically. If no mask exists yet, the image starts empty.
- **Using the masks:** read them with any tool, e.g. `tifffile`/`imageio`/`PIL` (`np.array(Image.open(p))`) or `cellpose.io.imread`. They are cellpose-ready: copy them next to the images and train with `--mask_filter _masks`.

**Supported images:** `.png .jpg .jpeg .tif .tiff .bmp .webp` in the top level of the folder.
- RGB, RGBA, grayscale, 16-bit and float images, as well as channel-first TIFFs, are all shown with sensible contrast.
- Files that look like segmentation outputs (`*_masks.*`, `*_cp_masks.*`, `*_flows.*`, `*_outlines.*`) are skipped.
- It is designed for tiles up to about 4096×4096 px.

## Using it

| Action | How |
|---|---|
| **Draw a new cell** | Lasso tool (`L`, default): hold the left mouse button, trace the outline and release. |
| **Draw a new cell, cellpose-style** | Cellpose tool (`C`): click once to start, then move along the outline **without holding** the button. The mask closes when you return to the small circle at the start point. Click again to close it early, `Esc` cancels. You can zoom and pan while tracing. |
| Add a region to a cell | `Shift` + lasso (or `Shift` on the cellpose start click). It adds to the selected cell, or to the cell where you start. |
| Cut a region away | `Alt` + lasso (or `Alt` on the cellpose start click). |
| Brush / eraser | `B` / `E`. The brush paints the selected cell, or a new cell when nothing is selected. `[` `]` change the size. |
| Start a new cell with the brush | `N` (deselects) |
| Select a cell | Left-click it (lasso tool) or right-click it (any tool, including cellpose). You can also click it in the cell list. |
| Next / previous cell | `Tab` / `Shift+Tab`. The view centres on the cell. |
| **Delete a cell** | `Ctrl`/`⌘` + click it, or `Del` / `Backspace` for the selected cell. |
| Zoom | Mouse wheel (zooms at the cursor), `+` / `-`, and `F` to fit the image to the window. |
| Pan | Grab tool (`G`): left-drag moves the image at the current zoom, never draws, and a click selects a cell. In any tool you can also right- or middle-drag, or hold `Space` and drag. |
| **Next / previous image** | `→` / `←`, or click a file in the list. |
| Show/hide masks · outlines only | `H` · `O`. There is also an opacity slider in the toolbar. |
| Preserve cells | `P` (on by default). New strokes then never paint over other cells; turn it off to overwrite. |
| Undo / redo | `Ctrl+Z` / `Ctrl+Shift+Z` (or `Ctrl+Y`) |
| Save now | `Ctrl+S`. You never need to: saving happens about 1 s after each edit and whenever you switch images. |
| Help | `?` |

**File list:**
- A green dot marks images that already have a mask, and the number next to it is the cell count.
- **todo** hides finished images, so `→` only steps through the remaining ones.
- On startup the first image without a mask is opened.

## Development

```bash
pip install -e '.[test]'
pytest
```

Code layout:
- `hne_annotate/server.py`: the HTTP server, standard library only.
- `hne_annotate/imageio_utils.py`: image conversion and mask I/O.
- `hne_annotate/static/`: the web page, plain ES modules with no build step:
  - `labels.js`: label state and edits;
  - `viewer.js`: canvas rendering;
  - `main.js`: UI wiring.
