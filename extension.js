// Mirror: a camera preview in a top bar dropdown, to check how you look
// before a call. The camera is on only while the dropdown is open. Its
// right-click menu picks the camera when there's more than one.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import St from 'gi://St';

import {CameraList, CameraStream} from './camera.js';

// Frames are this wide (pixels): sharp in a menu on a 2× screen.
const FRAME_WIDTH = 640;
const CORNER_RADIUS = 12;
// The preview's width when nothing else sets it (px).
const NATURAL_WIDTH = 320;
// A menu moving between quick settings and the top bar unmaps the preview
// for a moment: the camera stays on that long.
const STOP_DELAY_MS = 300;

const CORNERS_DECLARATIONS = `
uniform vec2 size;
uniform float radius;
`;

// After the default fragment code: cogl_color_out is the actor's pixel
// (premultiplied). Corners outside the radius fade out over one pixel.
const CORNERS_CODE = `
vec2 p = cogl_tex_coord_in[0].xy * size;
vec2 q = min(p, size - p);
if (q.x < radius && q.y < radius)
    cogl_color_out *= clamp(radius + 0.5 - distance(q, vec2(radius)), 0.0, 1.0);
`;

const RoundedCorners = GObject.registerClass(
class RoundedCorners extends Clutter.ShaderEffect {
    vfunc_get_static_snippet() {
        return Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT,
            CORNERS_DECLARATIONS, CORNERS_CODE);
    }

    setGeometry(width, height, radius) {
        this.set_uniform_float('size', 2, [width, height]);
        this.set_uniform_float('radius', 1, [radius]);
        this.queue_repaint();
    }
});

const Preview = GObject.registerClass({
    Signals: {'shown-changed': {param_types: [GObject.TYPE_BOOLEAN]}},
}, class Preview extends St.Widget {
    constructor() {
        super({
            style_class: 'turtle-mirror-preview',
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
        });
        this._aspect = 4 / 3;

        // Mirrored, like a mirror.
        this._image = new Clutter.Actor({
            x_expand: true,
            y_expand: true,
            content_gravity: Clutter.ContentGravity.RESIZE_ASPECT,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
            scale_x: -1,
            visible: false,
        });
        this.add_child(this._image);

        this._status = new St.Label({
            style_class: 'turtle-mirror-status',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._status);

        this._corners = new RoundedCorners();
        this.add_effect(this._corners);

        this.connect('notify::width', () => this._syncCorners());
        this.connect('notify::height', () => this._syncCorners());
        this.connect('notify::mapped', () => this.emit('shown-changed', this.mapped));
    }

    // As wide as the menu makes it, and as tall as the camera's picture is
    // at that width.
    vfunc_get_preferred_width(_forHeight) {
        return [0, NATURAL_WIDTH];
    }

    vfunc_get_preferred_height(forWidth) {
        const height = Math.round((forWidth >= 0 ? forWidth : NATURAL_WIDTH) / this._aspect);
        return [height, height];
    }

    _syncCorners() {
        const [width, height] = [this.width, this.height];
        // (An offscreen effect can't draw something of no size.)
        this._corners.enabled = width >= 1 && height >= 1;
        if (this._corners.enabled)
            this._corners.setGeometry(width, height, CORNER_RADIUS);
    }

    showStatus(text) {
        this._image.visible = false;
        this._image.content = null;
        this._status.text = text;
        this._status.visible = true;
    }

    showFrame(data, width, height) {
        let content = this._image.content;
        if (!content || this._frameWidth !== width || this._frameHeight !== height) {
            content = St.ImageContent.new_with_preferred_size(width, height);
            this._image.content = content;
            this._frameWidth = width;
            this._frameHeight = height;
            if (this._aspect !== width / height) {
                this._aspect = width / height;
                this.queue_relayout();
            }
        }
        const cogl = global.stage.context.get_backend().get_cogl_context();
        content.set_bytes(cogl, new GLib.Bytes(data), Cogl.PixelFormat.RGBA_8888,
            width, height, width * 4);
        this._image.visible = true;
        this._status.visible = false;
    }

});

export default class MirrorExtension {
    enable(ctx) {
        this._ctx = ctx;
        this._stream = null;
        this._stopId = 0;
        ctx.loadStylesheet('stylesheet.css');

        // GStreamer runs in a helper process (helper.js), never in the shell.
        this._cameras = new CameraList(ctx.dir,
            ctx.guard(() => this._camerasChanged(), 'cameras changed'),
            message => ctx.warn(message));

        this._control = ctx.registerControl({
            id: 'mirror',
            name: 'Mirror',
            icon: 'icons/camera-web-symbolic.svg',
            hasMenu: true,
            // A click opens the mirror (a 2×1 tile's click would toggle).
            supportedViews: ['small'],
            placement: 'panel',
            buildMenu: menu => this._buildMenu(menu),
            getContextSettings: () => this._contextSettings(),
        });
        this._syncSubtitle();
    }

    disable() {
        this._stopStream();
        if (this._stopId) {
            this._ctx.removeTimeout(this._stopId);
            this._stopId = 0;
        }
        this._cameras?.destroy();
        this._cameras = null;
        this._preview = null;
        this._popup = null;
        this._control = null;
        this._ctx = null;
    }

    _buildMenu(menu) {
        this._stopStream();
        const preview = new Preview();
        const sync = this._ctx.guard(() => this._syncShown(), 'preview shown');
        preview.connect('shown-changed', sync);
        this._preview = preview;
        menu.addWidget(preview);

        // Quick settings keeps every control's menu mapped (see-through)
        // while it's open, even closed ones: being mapped isn't being shown.
        // The menu's open state is. (The extension API doesn't give it
        // yet: the menu is the actors' _delegate, as for the shell's own.)
        let popup = null;
        for (let a = preview.get_parent(); a && !popup; a = a.get_parent()) {
            if (typeof a._delegate?.isOpen === 'boolean' && a._delegate.connect)
                popup = a._delegate;
        }
        this._popup = popup;
        const openId = popup?.connect('open-state-changed', sync) ?? 0;

        preview.connect('destroy', () => {
            if (openId)
                popup.disconnect(openId);
            if (this._preview !== preview)
                return;
            this._preview = null;
            this._popup = null;
            this._stopStream();
        });
    }

    // Shown: mapped, in a menu that's open.
    get _shown() {
        return !!this._preview?.mapped && (this._popup?.isOpen ?? true);
    }

    // --- Cameras ---

    get _cameraList() {
        return this._cameras?.cameras ?? [];
    }

    _currentCamera() {
        const cameras = this._cameraList;
        const key = this._ctx.store.get('camera', null);
        return cameras.find(c => c.key === key) ?? cameras[0] ?? null;
    }

    _selectCamera(key) {
        this._ctx.store.set('camera', key);
        this._syncSubtitle();
        this._restartIfShown();
    }

    _camerasChanged() {
        this._syncSubtitle();
        this._control?.notifyContextSettingsChanged();
        // The camera shown went away, or the first one came.
        if (this._stream?.key !== this._currentCamera()?.key)
            this._restartIfShown();
    }

    _syncSubtitle() {
        if (!this._control)
            return;
        // Which camera, when there's a choice.
        this._control.subtitle = this._cameraList.length > 1
            ? this._currentCamera()?.name ?? null : null;
    }

    _contextSettings() {
        const cameras = this._cameraList;
        if (cameras.length < 2)
            return [];
        return [{
            type: 'radio',
            label: 'Camera',
            value: this._currentCamera()?.key,
            options: cameras.map(c => ({value: c.key, label: c.name})),
            onChange: key => this._selectCamera(key),
        }];
    }

    // --- The stream, while the preview shows ---

    _syncShown() {
        if (this._shown) {
            if (this._stopId) {
                this._ctx.removeTimeout(this._stopId);
                this._stopId = 0;
            }
            if (!this._stream) {
                this._startStream();
                // Cameras without a device node (PipeWire's own) only show
                // up here.
                this._cameras.refresh();
            }
        } else if (this._stream && !this._stopId) {
            this._stopId = this._ctx.addTimeout(STOP_DELAY_MS, () => {
                this._stopId = 0;
                if (!this._shown)
                    this._stopStream();
            });
        }
    }

    _restartIfShown() {
        this._stopStream();
        if (this._shown)
            this._startStream();
    }

    _startStream() {
        if (this._stream || !this._preview)
            return;
        const preview = this._preview;
        const camera = this._currentCamera();
        if (!camera) {
            preview.showStatus('No camera found');
            return;
        }
        preview.showStatus('Starting camera…');
        const stream = new CameraStream(this._ctx.dir, camera.key, {
            width: FRAME_WIDTH,
            onFrame: this._ctx.guard((data, width, height) => {
                if (this._stream === stream)
                    preview.showFrame(data, width, height);
            }, 'frame'),
            onError: this._ctx.guard(reason => {
                if (this._stream !== stream)
                    return;
                this._ctx.warn(`${camera.name}: ${reason}`);
                this._stream = null;
                preview.showStatus('Can\'t open the camera');
            }, 'stream error'),
        });
        this._stream = stream;
        stream.start();
    }

    _stopStream() {
        const stream = this._stream;
        this._stream = null;
        stream?.stop();
        this._preview?.showStatus('');
    }
}
