import GLib from "gi://GLib";
import Gio from "gi://Gio";
import Meta from "gi://Meta";
import Clutter from "gi://Clutter";
import St from "gi://St";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";

const TACTILE_UUID = "tactile@lundal.io";
const POLL_INTERVAL_MS = 16;
const TOP_EDGE_THRESHOLD_PX = 10;
const RETRY_INTERVAL_MS = 20;
const RETRY_MAX_ATTEMPTS = 5;
const SHIFT_MASK = Clutter.ModifierType.SHIFT_MASK;
const MOVE_OPS = new Set(
    [
        Meta.GrabOp.MOVING,
        Meta.GrabOp.KEYBOARD_MOVING,
        Meta.GrabOp.MOVING_UNCONSTRAINED,
    ].filter((v) => typeof v === "number"),
);

function sumAll(arr) {
    let s = 0;
    for (const v of arr) s += v;
    return s;
}

function sumUntil(arr, n) {
    let s = 0;
    for (let i = 0; i < n; i++) s += arr[i];
    return s;
}

function isAlive(window) {
    return !!(window && window.get_compositor_private && window.get_compositor_private());
}

function loadTactileSettings() {
    const tactile = Extension.lookupByUUID(TACTILE_UUID);
    if (!tactile) return null;
    const schemaDir = tactile.dir.get_child("schemas").get_path();
    const source = Gio.SettingsSchemaSource.new_from_directory(
        schemaDir,
        Gio.SettingsSchemaSource.get_default(),
        false,
    );
    const schema = source.lookup("org.gnome.shell.extensions.tactile", false);
    if (!schema) return null;
    return new Gio.Settings({ settingsSchema: schema });
}

function readLayoutForMonitor(settings, monitorIdx) {
    const layoutNum = settings.get_int(`monitor-${monitorIdx}-layout`);
    const prefix = layoutNum === 1 ? "" : `layout-${layoutNum}-`;
    const numCols = settings.get_int("grid-cols");
    const numRows = settings.get_int("grid-rows");
    const cols = [];
    const rows = [];
    for (let c = 0; c < numCols; c++) {
        const w = settings.get_int(`${prefix}col-${c}`);
        if (w > 0) cols.push(w);
    }
    for (let r = 0; r < numRows; r++) {
        const w = settings.get_int(`${prefix}row-${r}`);
        if (w > 0) rows.push(w);
    }
    return { cols, rows, gap: settings.get_int("gap-size") };
}

function isMoveOp(op) {
    return MOVE_OPS.has(op);
}

export default class TactileDragExtension extends Extension {
    enable() {
        this._tactileSettings = loadTactileSettings();
        if (!this._tactileSettings) {
            console.warn(`tactile-drag: ${TACTILE_UUID} not found; extension idle.`);
            return;
        }

        this._mutterSettings = new Gio.Settings({ schemaId: "org.gnome.mutter" });
        this._origEdgeTiling = this._mutterSettings.get_boolean("edge-tiling");
        if (this._origEdgeTiling) {
            this._mutterSettings.set_boolean("edge-tiling", false);
        }

        this._grabBeginId = global.display.connect(
            "grab-op-begin",
            (_display, window, op) => this._onGrabBegin(window, op),
        );
        this._grabEndId = global.display.connect(
            "grab-op-end",
            (_display, window, op) => this._onGrabEnd(window, op),
        );
    }

    disable() {
        if (this._grabBeginId) {
            global.display.disconnect(this._grabBeginId);
            this._grabBeginId = 0;
        }
        if (this._grabEndId) {
            global.display.disconnect(this._grabEndId);
            this._grabEndId = 0;
        }
        if (this._pollSourceId) {
            GLib.Source.remove(this._pollSourceId);
            this._pollSourceId = 0;
        }
        this._cancelRetry();
        this._clearDraggedWindow();
        this._destroyOverlay();
        if (this._mutterSettings && typeof this._origEdgeTiling === "boolean") {
            this._mutterSettings.set_boolean("edge-tiling", this._origEdgeTiling);
        }
        this._tactileSettings = null;
        this._mutterSettings = null;
        this._origEdgeTiling = undefined;
    }

    _onGrabBegin(window, op) {
        if (!window || !isMoveOp(op)) return;
        if (!this._tactileSettings) return;
        this._cancelRetry();
        this._clearDraggedWindow();
        this._draggedWindow = window;
        this._draggedUnmanagedId = window.connect("unmanaged", () => this._abortDrag());
        this._armed = false;
        this._anchorCell = null;
        this._currentCell = null;
        if (this._pollSourceId) GLib.Source.remove(this._pollSourceId);
        this._pollSourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_INTERVAL_MS, () => {
            this._poll();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _onGrabEnd(_window, _op) {
        if (!this._draggedWindow) return;
        if (this._pollSourceId) {
            GLib.Source.remove(this._pollSourceId);
            this._pollSourceId = 0;
        }
        const window = this._draggedWindow;
        const armed = this._armed;
        const anchor = this._anchorCell;
        const current = this._currentCell;
        this._destroyOverlay();
        this._clearDraggedWindow();
        this._armed = false;
        this._anchorCell = null;
        this._currentCell = null;
        if (armed && current && isAlive(window)) {
            this._snapWindow(window, this._rectFromCells(anchor, current));
        }
    }

    _abortDrag() {
        if (this._pollSourceId) {
            GLib.Source.remove(this._pollSourceId);
            this._pollSourceId = 0;
        }
        this._destroyOverlay();
        this._clearDraggedWindow();
        this._armed = false;
        this._anchorCell = null;
        this._currentCell = null;
    }

    _clearDraggedWindow() {
        if (this._draggedWindow && this._draggedUnmanagedId) {
            try {
                this._draggedWindow.disconnect(this._draggedUnmanagedId);
            } catch (_e) {
                // Window already unmanaged; handler is gone with it.
            }
        }
        this._draggedUnmanagedId = 0;
        this._draggedWindow = null;
    }

    _poll() {
        if (!this._draggedWindow) return;
        const [x, y, mods] = global.get_pointer();
        const monitorIdx = this._monitorAt(x, y);
        if (monitorIdx === -1) return;
        const monitor = Main.layoutManager.monitors[monitorIdx];
        const atTopEdge = y <= monitor.y + TOP_EDGE_THRESHOLD_PX;

        if (!this._armed) {
            if (atTopEdge) {
                this._buildOverlayForMonitor(monitorIdx);
                this._armed = true;
            } else {
                return;
            }
        } else if (atTopEdge && monitorIdx !== this._currentMonitor) {
            this._buildOverlayForMonitor(monitorIdx);
            this._anchorCell = null;
            this._currentCell = null;
        }

        this._updateHoveredCell(x, y, (mods & SHIFT_MASK) !== 0);
    }

    _monitorAt(x, y) {
        const monitors = Main.layoutManager.monitors;
        for (let i = 0; i < monitors.length; i++) {
            const m = monitors[i];
            if (x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height) return i;
        }
        return -1;
    }

    _buildOverlayForMonitor(idx) {
        this._destroyOverlay();
        const workspace = global.workspace_manager.get_active_workspace();
        const workArea = workspace.get_work_area_for_monitor(idx);
        const layout = readLayoutForMonitor(this._tactileSettings, idx);
        if (layout.cols.length === 0 || layout.rows.length === 0) return;
        this._workArea = workArea;

        this._overlay = new St.Widget({
            style_class: "tactile-drag-overlay",
            x: workArea.x,
            y: workArea.y,
            width: workArea.width,
            height: workArea.height,
            reactive: false,
            can_focus: false,
            track_hover: false,
        });

        this._cells = [];
        const sumCols = sumAll(layout.cols);
        const sumRows = sumAll(layout.rows);
        const g = layout.gap;

        for (let r = 0; r < layout.rows.length; r++) {
            for (let c = 0; c < layout.cols.length; c++) {
                const x0 = Math.floor((workArea.width * sumUntil(layout.cols, c)) / sumCols);
                const x1 = Math.floor((workArea.width * sumUntil(layout.cols, c + 1)) / sumCols);
                const y0 = Math.floor((workArea.height * sumUntil(layout.rows, r)) / sumRows);
                const y1 = Math.floor((workArea.height * sumUntil(layout.rows, r + 1)) / sumRows);
                const cell = new St.Widget({
                    style_class: "tactile-drag-cell",
                    x: x0 + g,
                    y: y0 + g,
                    width: Math.max(1, x1 - x0 - g * 2),
                    height: Math.max(1, y1 - y0 - g * 2),
                    reactive: false,
                });
                cell._col = c;
                cell._row = r;
                cell._bounds = {
                    sx: workArea.x + x0,
                    sy: workArea.y + y0,
                    sw: x1 - x0,
                    sh: y1 - y0,
                    tx: workArea.x + x0 + g,
                    ty: workArea.y + y0 + g,
                    tw: Math.max(1, x1 - x0 - g * 2),
                    th: Math.max(1, y1 - y0 - g * 2),
                };
                this._overlay.add_child(cell);
                this._cells.push(cell);
            }
        }
        Main.layoutManager.uiGroup.add_child(this._overlay);
        this._currentMonitor = idx;
    }

    _cellAt(x, y) {
        if (!this._cells || !this._workArea) return null;
        const wa = this._workArea;
        const cx = Math.max(wa.x, Math.min(wa.x + wa.width - 1, x));
        const cy = Math.max(wa.y, Math.min(wa.y + wa.height - 1, y));
        let best = null;
        let bestDist = Infinity;
        for (const cell of this._cells) {
            const b = cell._bounds;
            if (cx >= b.sx && cx < b.sx + b.sw && cy >= b.sy && cy < b.sy + b.sh) return cell;
            const dx = Math.max(b.sx - cx, 0, cx - (b.sx + b.sw - 1));
            const dy = Math.max(b.sy - cy, 0, cy - (b.sy + b.sh - 1));
            const dist = dx * dx + dy * dy;
            if (dist < bestDist) {
                bestDist = dist;
                best = cell;
            }
        }
        return best;
    }

    _updateHoveredCell(x, y, shiftHeld) {
        if (!this._cells) return;
        const cell = this._cellAt(x, y);
        this._currentCell = cell;
        if (shiftHeld) {
            if (!this._anchorCell && cell) this._anchorCell = cell;
        } else {
            this._anchorCell = null;
        }
        this._refreshHighlights();
    }

    _refreshHighlights() {
        if (!this._cells) return;
        for (const cell of this._cells) cell.remove_style_class_name("tactile-drag-cell-hover");
        const c = this._currentCell;
        if (!c) return;
        const a = this._anchorCell ?? c;
        const minCol = Math.min(a._col, c._col);
        const maxCol = Math.max(a._col, c._col);
        const minRow = Math.min(a._row, c._row);
        const maxRow = Math.max(a._row, c._row);
        for (const cell of this._cells) {
            if (
                cell._col >= minCol &&
                cell._col <= maxCol &&
                cell._row >= minRow &&
                cell._row <= maxRow
            ) {
                cell.add_style_class_name("tactile-drag-cell-hover");
            }
        }
    }

    _rectFromCells(a, c) {
        const cells = a ? [a, c] : [c];
        let tx = Infinity;
        let ty = Infinity;
        let tx2 = -Infinity;
        let ty2 = -Infinity;
        for (const cell of cells) {
            tx = Math.min(tx, cell._bounds.tx);
            ty = Math.min(ty, cell._bounds.ty);
            tx2 = Math.max(tx2, cell._bounds.tx + cell._bounds.tw);
            ty2 = Math.max(ty2, cell._bounds.ty + cell._bounds.th);
        }
        return { tx, ty, tw: tx2 - tx, th: ty2 - ty };
    }

    _destroyOverlay() {
        if (this._overlay) {
            this._overlay.destroy();
            this._overlay = null;
        }
        this._cells = null;
        this._workArea = null;
        this._currentMonitor = -1;
    }

    _snapWindow(window, b) {
        this._cancelRetry();
        if (!isAlive(window)) return;

        if (typeof window.get_maximize_flags === "function") {
            if (window.get_maximize_flags()) window.set_unmaximize_flags(Meta.MaximizeFlags.BOTH);
        } else if (window.get_maximized && window.get_maximized()) {
            window.unmaximize(Meta.MaximizeFlags.BOTH);
        }
        window.move_resize_frame(true, b.tx, b.ty, b.tw, b.th);

        this._retryWindow = window;
        this._retryUnmanagedId = window.connect("unmanaged", () => this._cancelRetry());
        let attempts = 1;
        this._retrySourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RETRY_INTERVAL_MS, () => {
            const w = this._retryWindow;
            if (!isAlive(w) || attempts >= RETRY_MAX_ATTEMPTS) {
                this._cancelRetry();
                return GLib.SOURCE_REMOVE;
            }
            const rect = w.get_frame_rect();
            if (rect.x !== b.tx || rect.y !== b.ty || rect.width !== b.tw || rect.height !== b.th) {
                if (attempts % 2 === 1) w.move_frame(true, b.tx, b.ty);
                else w.move_resize_frame(true, b.tx, b.ty, b.tw, b.th);
            }
            attempts += 1;
            return GLib.SOURCE_CONTINUE;
        });
    }

    _cancelRetry() {
        if (this._retrySourceId) {
            GLib.Source.remove(this._retrySourceId);
            this._retrySourceId = 0;
        }
        if (this._retryWindow && this._retryUnmanagedId) {
            try {
                this._retryWindow.disconnect(this._retryUnmanagedId);
            } catch (_e) {
                // Window already unmanaged; handler is gone with it.
            }
        }
        this._retryUnmanagedId = 0;
        this._retryWindow = null;
    }
}
