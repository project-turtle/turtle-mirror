# Mirror

Check how you look before a call. Mirror adds a camera button to the
[Turtle Shell](https://github.com/project-turtle/turtle-shell) top bar: click it and a
small mirrored camera preview drops down. The camera is on only while the preview is
open.

If you have more than one camera, right-click the button and pick one under
**Camera**. Mirror remembers your choice. The preview's header shows which camera
it's using.

To install it, open Settings → Extensions, click **+**, choose **GitHub Repository…**
and enter `project-turtle/turtle-mirror`. You can also run
`turtle-ext install github:project-turtle/turtle-mirror`.

## How it works

The shell never loads GStreamer. `helper.js` is a small `gjs` program that lists the
cameras and streams the chosen one: it scales the picture to 640 pixels wide and sends
raw frames to the shell through a pipe. The shell (`camera.js`, `extension.js`) only
draws them. This keeps the shell responsive when GStreamer is slow to start (it
rescans its plugins after updates) and keeps it running if a camera driver crashes.

Cameras come from GStreamer's device monitor, so PipeWire cameras (libcamera) and
V4L2 cameras both work. The list refreshes when a camera is plugged in or removed,
and each time the preview opens.

## Needs

`gjs`, GStreamer 1.22 or newer with its base plugins, and for PipeWire cameras
`pipewire-gstreamer`. Fedora Workstation has all of them.

## Release

Change `"version"` in `manifest.json`, commit, and push a matching tag like
`v1.0.1`. The workflow builds the `.turtle-ext` and publishes the release.

Mirror is licensed under GPL-2.0-or-later. See `LICENSE`.
