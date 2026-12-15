// The camera helper: GStreamer runs here, in its own process, never in the
// shell. Loading GStreamer can block for a long time (a plugin registry
// scan after an update, which may wait on the compositor), and a camera
// driver's crash would take the shell with it.
//
//   gjs -m helper.js list
//       Prints the cameras as JSON, [{key, name}], and exits.
//   gjs -m helper.js stream <key> <width> <parent pid>
//       Streams that camera, scaled to <width> pixels with square pixels,
//       as RGBA frames on stdout: width and height (uint32, little-endian),
//       then width × height × 4 bytes. Runs until it's killed, stdout
//       closes, or the parent exits. Errors go to stderr (exit status 2).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gst from 'gi://Gst?version=1.0';
// Also wraps appsink as GstApp.AppSink (try_pull_sample()).
import GstApp from 'gi://GstApp?version=1.0';
import System from 'system';

// GioUnix since GLib 2.80 (Gio.UnixOutputStream before).
const GioUnix = await import('gi://GioUnix').then(m => m.default, () => null);

Gst.init(null);

// Properties that name a camera the same way across reboots, best first.
const KEY_PROPERTIES = ['node.name', 'object.path', 'api.v4l2.path', 'device.path'];

function deviceKey(device) {
    const props = device.get_properties();
    for (const name of KEY_PROPERTIES) {
        const value = props?.get_string(name);
        if (value)
            return value;
    }
    return device.get_display_name();
}

// PipeWire's provider hides V4L2's, so a camera shows once. Cameras with the
// same name (one camera as a libcamera and a V4L2 node) show once too.
function cameras() {
    const monitor = new Gst.DeviceMonitor();
    monitor.add_filter('Video/Source', null);
    monitor.start();
    const names = new Set();
    const list = [];
    for (const device of monitor.get_devices() ?? []) {
        const name = device.get_display_name();
        if (names.has(name))
            continue;
        names.add(name);
        list.push({key: deviceKey(device), name, device});
    }
    monitor.stop();
    return list;
}

// The pipeline playing, stopped before exiting.
let current = null;

function exit(status) {
    current?.set_state(Gst.State.NULL);
    System.exit(status);
}

function fail(message) {
    printerr(message);
    exit(2);
}

function stdout() {
    const OutputStream = GioUnix?.OutputStream ?? Gio.UnixOutputStream;
    return new OutputStream({fd: 1, close_fd: false});
}

// What to ask the camera for, in turn, until one plays: raw video (most
// cameras), MJPEG (some USB cameras only offer it at useful sizes), then
// anything raw. Square pixels: PipeWire nodes that don't say leave
// pipewiresrc picking 1/2147483647, which the scaler can't scale.
const SOURCE_FORMATS = [
    {caps: 'video/x-raw,width=[1,1920],height=[1,1080],pixel-aspect-ratio=1/1'},
    {caps: 'image/jpeg,width=[1,1920],height=[1,1080],pixel-aspect-ratio=1/1', decoder: 'jpegdec'},
    {caps: 'video/x-raw,pixel-aspect-ratio=1/1'},
    {caps: 'video/x-raw'},
];

function make(factory) {
    const element = Gst.ElementFactory.make(factory, null);
    if (!element)
        throw new Error(`The GStreamer element ${factory} is missing`);
    return element;
}

function capsFilter(caps) {
    const filter = make('capsfilter');
    filter.caps = Gst.Caps.from_string(caps);
    return filter;
}

function buildPipeline(device, format, width) {
    const pipeline = new Gst.Pipeline({name: 'turtle-mirror'});
    const source = device.create_element(null);
    if (!source)
        throw new Error('The camera has no source element');
    const elements = [source, capsFilter(format.caps)];
    if (format.decoder)
        elements.push(make(format.decoder));
    elements.push(make('videoconvertscale'));
    elements.push(capsFilter(`video/x-raw,format=RGBA,width=${width},pixel-aspect-ratio=1/1`));
    const sink = make('appsink');
    sink.max_buffers = 1;
    // Keep the newest frame (drop is deprecated in GStreamer 1.28).
    if (GstApp.AppLeakyType)
        sink.leaky_type = GstApp.AppLeakyType.DOWNSTREAM;
    else
        sink.drop = true;
    sink.sync = false;
    sink.enable_last_sample = false;
    elements.push(sink);
    elements.forEach(e => pipeline.add(e));
    for (let i = 0; i + 1 < elements.length; i++) {
        if (!elements[i].link(elements[i + 1]))
            throw new Error(`Can't link ${elements[i].name} to ${elements[i + 1].name}`);
    }
    return {pipeline, sink};
}

const POLL_NS = 100 * Gst.MSECOND;
const STOP_MESSAGES = Gst.MessageType.ERROR | Gst.MessageType.EOS;

// Plays one format: true when frames came (until the camera stopped), an
// error message when it never played.
function play(device, format, width, out, parentPid) {
    if (format.decoder && !Gst.ElementFactory.find(format.decoder))
        return `no ${format.decoder}`;
    let pipeline, sink;
    try {
        ({pipeline, sink} = buildPipeline(device, format, width));
    } catch (e) {
        return e.message;
    }
    current = pipeline;
    const bus = pipeline.get_bus();
    const header = new Uint8Array(8);
    const view = new DataView(header.buffer);
    let frames = 0;
    if (pipeline.set_state(Gst.State.PLAYING) === Gst.StateChangeReturn.FAILURE) {
        const message = bus.pop_filtered(Gst.MessageType.ERROR);
        pipeline.set_state(Gst.State.NULL);
        current = null;
        return message ? message.parse_error()[0].message : 'It would not play';
    }
    for (;;) {
        const message = bus.pop_filtered(STOP_MESSAGES);
        if (message) {
            pipeline.set_state(Gst.State.NULL);
            current = null;
            if (message.type === Gst.MessageType.EOS)
                fail('The camera stopped');
            const [error, debug] = message.parse_error();
            const detail = `${error.message}${debug ? ` (${debug})` : ''}`;
            if (frames > 0)
                fail(detail);
            return detail;
        }
        if (!GLib.file_test(`/proc/${parentPid}`, GLib.FileTest.EXISTS))
            exit(0);
        const sample = sink.try_pull_sample(POLL_NS);
        if (!sample)
            continue;
        const structure = sample.get_caps()?.get_structure(0);
        const buffer = sample.get_buffer();
        if (!structure || !buffer)
            continue;
        const [, w] = structure.get_int('width');
        const [, h] = structure.get_int('height');
        const data = buffer.extract_dup(0, buffer.get_size());
        if (data.length < w * h * 4)
            continue;
        view.setUint32(0, w, true);
        view.setUint32(4, h, true);
        try {
            out.write_all(header, null);
            out.write_all(data.subarray(0, w * h * 4), null);
        } catch {
            // The shell stopped reading.
            exit(0);
        }
        frames++;
    }
}

function stream(key, width, parentPid) {
    const camera = cameras().find(c => c.key === key);
    if (!camera)
        fail(`No camera ${key}`);
    const out = stdout();
    let reason = '';
    for (const format of SOURCE_FORMATS)
        reason = play(camera.device, format, width, out, parentPid);
    fail(`${camera.name}: ${reason}`);
}

const [command, ...args] = ARGV;
switch (command) {
case 'list':
    print(JSON.stringify(cameras().map(({key, name}) => ({key, name}))));
    break;
case 'stream':
    stream(args[0], Math.max(16, parseInt(args[1]) || 640), parseInt(args[2]) || 1);
    break;
default:
    fail('Usage: helper.js list | stream <key> <width> <parent pid>');
}
