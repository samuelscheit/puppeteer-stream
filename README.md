# puppeteer-stream

An Extension for Puppeteer to retrieve audio and/or video streams of a page

<a href="https://www.npmjs.com/package/puppeteer-stream">
	<img src="https://img.shields.io/npm/v/puppeteer-stream">
</a>

## Recording video/audio from video conferencing calls

If you’re looking to use this repo to retrieve video or audio streams from meeting platforms like Zoom, Google Meet, Microsoft Teams, consider checking out [Recall.ai](https://www.recall.ai/?utm_source=github&utm_medium=sponsorship&utm_campaign=puppeteer-stream), an API for meeting recording.

## Requirements

- **Node.js >= 22.12.0**
- **Chrome / Chromium** (must be a full Chrome/Chromium build, not `chrome-headless-shell`, because extension loading requires full Chrome)

## Installation

```
npm i puppeteer-stream
```

## Usage

### Import

CommonJS:

```js
const { launch, getStream } = require("puppeteer-stream");
```

ESM:

```js
import { launch, getStream } from "puppeteer-stream";
```

### Launch

The method [`launch(options)`](https://github.com/SamuelScheit/puppeteer-stream/blob/main/src/PuppeteerStream.ts) takes all standard [Puppeteer `LaunchOptions`](https://pptr.dev/api/puppeteer.launchoptions) plus the following options:

```ts
{
	headless?: boolean | "new", // true (or "new") runs Chrome in new headless mode with audio enabled; default: false
	allowIncognito?: boolean, // enable the extension in incognito mode
	startDelay?: number, // delay (ms) after launch for extension startup (default: 250)
	closeDelay?: number, // delay (ms) before browser.close() completes to avoid TargetCloseError
	extensionPath?: string, // custom path to the unpacked puppeteer-stream extension directory
	enableExtensions?: string[], // load additional extensions from disk
}
```

and returns a `Promise<Browser>`.

#### Headless

Works in headless mode (no GUI/Xvfb needed) — set `headless: true` (or `headless: "new"`) in the [launch options](#launch). When `defaultViewport` is set, `--window-size`, `--ozone-override-screen-size`, and `--screen-info` are automatically configured so Chrome records at the full requested resolution instead of defaulting to 800×600.

### Get Stream

The method [`getStream(page, options)`](https://github.com/SamuelScheit/puppeteer-stream/blob/main/src/PuppeteerStream.ts) takes the following options:

```ts
{
	audio: boolean, // whether to capture audio
	video: boolean, // whether to capture video
	audioPlayback?: boolean, // route captured audio back to system speakers for real-time playback
	mimeType?: BrowserMimeType, // optional mime type, e.g. "video/webm", "audio/webm", "video/mp4;codecs=avc1,opus"
	audioBitsPerSecond?: number, // bitrate for audio
	videoBitsPerSecond?: number, // bitrate for video
	bitsPerSecond?: number, // combined bitrate fallback when audio/video bitrate is not specified
	frameSize?: number, // timeslice in ms for each MediaRecorder chunk (default: 20)
	delay?: number, // optional delay (ms) before starting MediaRecorder
	tabQuery?: TabQueryOptions, // chrome.tabs.query options to target a specific tab
	videoConstraints?: {
		mandatory?: MediaTrackConstraints,
		optional?: MediaTrackConstraints,
	},
	audioConstraints?: {
		mandatory?: MediaTrackConstraints,
		optional?: MediaTrackConstraints,
	},
	streamConfig?: {
		highWaterMarkMB?: number, // stream buffer size in MB (default: 8)
		closeTimeout?: number, // max wait (ms) for final flush in stream.stop() (default: 5000)
	},
}
```

and returns a `Promise<PuppeteerStream>` (a Node.js `Transform` stream with an async `stop()` method that flushes buffered MediaRecorder data and ends the stream cleanly).

For detailed documentation of `mimeType`, `audioBitsPerSecond`, `videoBitsPerSecond`, `bitsPerSecond`, and `frameSize` see [MediaRecorder](https://developer.mozilla.org/en-US/docs/Web/API/MediaRecorder/MediaRecorder), and for `videoConstraints` / `audioConstraints` see [MediaTrackConstraints](https://developer.mozilla.org/en-US/docs/Web/API/MediaTrackConstraints).

## Example

### [Save Stream to File:](/examples/file.js)

```js
const { launch, getStream, wss } = require("puppeteer-stream");
const fs = require("fs");

const file = fs.createWriteStream(__dirname + "/test.webm");

async function test() {
	const browser = await launch({
		executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		// or on Linux: "/usr/bin/google-chrome-stable" or "/usr/bin/chromium"
		// or on Windows: "C:/Program Files/Google/Chrome/Application/chrome.exe"
		headless: true,
		defaultViewport: {
			width: 1920,
			height: 1080,
		},
	});

	const page = await browser.newPage();
	await page.goto("https://www.youtube.com/embed/9bZkp7q19f0?autoplay=1");
	const stream = await getStream(page, { audio: true, video: true });
	console.log("recording");

	stream.pipe(file);
	setTimeout(async () => {
		await stream.stop(); // flushes buffered data cleanly and ends the stream
		file.close();
		console.log("finished");

		await browser.close();
		(await wss).close();
	}, 1000 * 10);
}

test();
```

## Docker

Use a modern Node 22+ image with an up-to-date Chrome/Chromium binary (see the included [`Dockerfile`](/Dockerfile)). Outdated images such as `zenika/alpine-chrome` ship old Chromium builds that lack the `Extensions.loadUnpacked` CDP command required by Puppeteer 24+.

## Yarn PnP

Chrome cannot load unpacked extensions directly from Yarn PnP `.zip` archives. `puppeteer-stream` v4 automatically extracts the extension to a temporary directory when running under Yarn PnP; you can also override the directory explicitly with `launch({ extensionPath: "..." })`.

### [Stream to Discord](/examples/discord.js)

### [Stream Spotify](https://www.npmjs.com/package/spotify-playback-sdk-node)

### [Use puppeteer-extra plugins](/examples/puppeteer-extra.js)
