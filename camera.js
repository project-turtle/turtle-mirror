// The shell's side of the camera helper (helper.js): the list of cameras
// (CameraList) and one camera's frames (CameraStream). GStreamer only runs
// in the helper's process; everything here is asynchronous.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const LIST_TIMEOUT_MS = 15000;
// Device nodes come in bursts when a camera is plugged in.
const RELIST_DELAY_MS = 1000;
const HEADER_SIZE = 8;
const MAX_FRAME_BYTES = 4096 * 4096 * 4;
const READ_CHUNK = 1 << 20;

function helperArgv(dir, ...args) {
    const gjs = GLib.find_program_in_path('gjs') ?? GLib.find_program_in_path('gjs-console');
    if (!gjs)
        throw new Error('gjs is missing');
    return [gjs, '-m', dir.get_child('helper.js').get_path(), ...args];
}

/**
 * The cameras, from the helper: listed at first, when camera devices come
 * or go in /dev, and when refresh() asks (PipeWire-only cameras have no
 * device node).
 */
export class CameraList {
    /**
     * @param {Gio.File} dir - the extension's folder
     * @param {Function} onChanged - called when the list changes
     * @param {Function} onWarning - (message)
     */
    constructor(dir, onChanged, onWarning) {
        this._dir = dir;
        this._onChanged = onChanged;
        this._onWarning = onWarning;
        this._cameras = [];
        this._cancellable = new Gio.Cancellable();
        this._listing = false;
        this._again = false;
        this._relistId = 0;

        try {
            this._devMonitor = Gio.File.new_for_path('/dev').monitor_directory(
                Gio.FileMonitorFlags.NONE, null);
            this._devMonitor.connect('changed', (_m, file) => {
                if (/^(video|media)\d+$/.test(file.get_basename()))
                    this._relistSoon();
            });
        } catch (e) {
            this._devMonitor = null;
            this._onWarning(`Can't watch /dev for cameras: ${e.message}`);
        }
        this.refresh();
    }

    /** @returns {{key: string, name: string}[]} */
    get cameras() {
        return this._cameras;
    }

    _relistSoon() {
        if (this._relistId)
            GLib.source_remove(this._relistId);
        this._relistId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RELIST_DELAY_MS, () => {
            this._relistId = 0;
            this.refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Lists the cameras again (onChanged() if they changed). */
    refresh() {
        if (this._listing) {
            this._again = true;
            return;
        }
        this._listing = true;
        let proc;
        try {
            proc = Gio.Subprocess.new(helperArgv(this._dir, 'list'),
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (e) {
            this._listing = false;
            this._onWarning(`Can't list cameras: ${e.message}`);
            return;
        }
        const killId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LIST_TIMEOUT_MS, () => {
            proc.force_exit();
            return GLib.SOURCE_REMOVE;
        });
        const cancellable = this._cancellable;
        proc.communicate_utf8_async(null, cancellable, (_p, result) => {
            GLib.source_remove(killId);
            if (cancellable.is_cancelled())
                return;
            this._listing = false;
            try {
                const [, stdout, stderr] = proc.communicate_utf8_finish(result);
                if (!proc.get_successful())
                    throw new Error(stderr?.trim() || `the helper exited with ${proc.get_exit_status()}`);
                this._update(JSON.parse(stdout));
            } catch (e) {
                this._onWarning(`Can't list cameras: ${e.message}`);
            }
            if (this._again) {
                this._again = false;
                this.refresh();
            }
        });
    }

    _update(cameras) {
        const same = cameras.length === this._cameras.length &&
            cameras.every((c, i) => c.key === this._cameras[i].key && c.name === this._cameras[i].name);
        this._cameras = cameras;
        if (!same)
            this._onChanged();
    }

    destroy() {
        this._cancellable.cancel();
        if (this._relistId) {
            GLib.source_remove(this._relistId);
            this._relistId = 0;
        }
        this._devMonitor?.cancel();
        this._devMonitor = null;
        this._cameras = [];
    }
}

/**
 * One camera's frames, scaled to a width, as RGBA bytes, from a helper
 * process that runs until stop().
 */
export class CameraStream {
    /**
     * @param {Gio.File} dir - the extension's folder
     * @param {string} key - the camera (CameraList)
     * @param {object} params
     * @param {number} params.width - the frames' width in pixels
     * @param {Function} params.onFrame - (Uint8Array rgba, width, height)
     * @param {Function} params.onError - (message): it stopped by itself
     */
    constructor(dir, key, {width, onFrame, onError}) {
        this._dir = dir;
        this.key = key;
        this._width = width;
        this._onFrame = onFrame;
        this._onError = onError;
        this._cancellable = new Gio.Cancellable();
        this._proc = null;
        this._stderr = [];
    }

    start() {
        let proc;
        try {
            const argv = helperArgv(this._dir, 'stream', this.key,
                String(this._width), String(new Gio.Credentials().get_unix_pid()));
            proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (e) {
            this._fail(e.message);
            return;
        }
        this._proc = proc;
        this._stdout = proc.get_stdout_pipe();
        this._readStderr(new Gio.DataInputStream({base_stream: proc.get_stderr_pipe()}));
        this._readFrame();

        const cancellable = this._cancellable;
        proc.wait_async(cancellable, (_p, result) => {
            try {
                proc.wait_finish(result);
            } catch {
                return;
            }
            if (cancellable.is_cancelled())
                return;
            // Let stderr's last lines in.
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                if (!cancellable.is_cancelled())
                    this._fail(this._stderr.at(-1) ?? `The camera helper exited with ${proc.get_exit_status()}`);
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    _readStderr(stream) {
        stream.read_line_async(GLib.PRIORITY_DEFAULT, this._cancellable, (s, result) => {
            let line;
            try {
                [line] = s.read_line_finish_utf8(result);
            } catch {
                return;
            }
            if (line === null)
                return;
            if (line.trim())
                this._stderr = [...this._stderr.slice(-9), line.trim()];
            this._readStderr(stream);
        });
    }

    // Reads exactly size bytes from the helper's stdout.
    _read(size, done) {
        const buffer = new Uint8Array(size);
        let filled = 0;
        const step = () => {
            this._stdout?.read_bytes_async(Math.min(size - filled, READ_CHUNK),
                GLib.PRIORITY_DEFAULT, this._cancellable, (s, result) => {
                    let chunk;
                    try {
                        chunk = s.read_bytes_finish(result).toArray();
                    } catch {
                        return;
                    }
                    // End of stream: wait_async() reports why.
                    if (chunk.length === 0)
                        return;
                    buffer.set(chunk, filled);
                    filled += chunk.length;
                    if (filled < size)
                        step();
                    else
                        done(buffer);
                });
        };
        step();
    }

    _readFrame() {
        this._read(HEADER_SIZE, header => {
            const view = new DataView(header.buffer);
            const width = view.getUint32(0, true);
            const height = view.getUint32(4, true);
            const size = width * height * 4;
            if (width === 0 || height === 0 || size > MAX_FRAME_BYTES) {
                this._fail(`The camera helper sent a ${width}×${height} frame`);
                return;
            }
            this._read(size, data => {
                this._onFrame?.(data, width, height);
                if (!this._cancellable.is_cancelled())
                    this._readFrame();
            });
        });
    }

    _fail(reason) {
        const onError = this._onError;
        this.stop();
        onError?.(reason);
    }

    stop() {
        this._onError = null;
        this._onFrame = null;
        this._cancellable.cancel();
        this._proc?.force_exit();
        this._proc = null;
        this._stdout = null;
    }
}
