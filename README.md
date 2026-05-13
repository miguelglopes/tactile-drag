# Tactile Drag

A mouse drag-to-tile companion for [Tactile](https://gitlab.com/lundal/tactile),
the keyboard-first window tiling extension for GNOME Shell.

Tactile lets you snap windows into a custom grid with keystrokes. **Tactile
Drag** adds the same snapping with the mouse: drag a window to the top edge
of the screen, the grid overlays your work area, drop the window in any cell
(or a rectangle of cells with Shift held), and it snaps.

It reads the grid configuration straight from Tactile's own gsettings, so
your existing Tactile layouts work without any extra setup.

## Why this exists

GNOME's built-in edge-tiling fills half the screen when you drag a window to
the top — useful on a 16:9 laptop, useless on a 49" ultrawide. Upstream
Tactile is intentionally keyboard-only ([issue #30](https://gitlab.com/lundal/tactile/-/work_items/30)
requested this exact feature and was marked `not planned`), so this lives
as a separate, optional companion extension.

## Requirements

- GNOME Shell 49 or 50
- [Tactile](https://gitlab.com/lundal/tactile) installed and enabled
- Works on both Wayland and X11

## Install

```bash
git clone https://github.com/miguelglopes/tactile-drag.git
ln -s "$PWD/tactile-drag/tactile-drag@mgl.local" \
      ~/.local/share/gnome-shell/extensions/tactile-drag@mgl.local

# Add to the enabled-extensions list
gsettings get org.gnome.shell enabled-extensions
# Then set it to the same list plus 'tactile-drag@mgl.local', e.g.:
# gsettings set org.gnome.shell enabled-extensions \
#   "['tactile@lundal.io', 'tactile-drag@mgl.local']"
```

Log out and log back in once so GNOME Shell discovers the new extension
(Wayland cannot rescan extension directories without restarting the shell).
After that, edits to the source are picked up via Looking Glass:

```
Alt+F2 → lg → Enter
Main.extensionManager.reloadExtension('tactile-drag@mgl.local')
```

Verify it is active:

```bash
gnome-extensions info tactile-drag@mgl.local
```

## Usage

1. **Configure your grid in Tactile** (`Super+Shift+T` → preferences). Tactile
   Drag uses whatever grid Tactile is set to for the monitor under the cursor.
2. **Drag any window's title bar.**
3. **Push the cursor into the top 10 px of the screen** — the grid overlays
   the work area and stays visible for the rest of the drag.
4. **Single cell:** move the cursor into the cell you want and release.
5. **Multi-cell rectangle:** in the cell where you want the rectangle to
   start, **hold Shift**, then move (with Shift still held) to the cell where
   you want it to end. Release the mouse to snap.
6. **Abort:** release Shift mid-drag to drop back to single-cell mode; release
   the mouse anywhere above the work area (e.g. in the top panel) to leave
   the window where it landed without snapping.

While Tactile Drag is enabled, GNOME's built-in `edge-tiling` is set to
`false` so the default half-screen snap does not fight with it. The previous
value is restored when the extension is disabled.

## Tunables

The constants at the top of `tactile-drag@mgl.local/extension.js`:

| Constant | Default | Meaning |
| --- | --- | --- |
| `TOP_EDGE_THRESHOLD_PX` | `10` | How close to the top edge (in pixels) the cursor must reach to arm the grid. |
| `POLL_INTERVAL_MS` | `16` | Pointer-poll interval. 16 ms ≈ 60 Hz. |
| `SHIFT_MASK` | `Clutter.ModifierType.SHIFT_MASK` | Modifier key that locks the anchor for multi-cell snap. |

Edit the file and reload with `Main.extensionManager.reloadExtension(...)` in
Looking Glass.

## License

GPL-3.0-or-later, matching Tactile's license.

## Credits

- [Per Thomas Lundal](https://gitlab.com/lundal) — author and maintainer of
  the original Tactile extension. The grid/layout maths used here mirror
  the geometry from `common/area.js` and `common/layout.js` in Tactile.
- [Tactile issue #30](https://gitlab.com/lundal/tactile/-/work_items/30) —
  the original drag-to-snap feature request that prompted this companion.
