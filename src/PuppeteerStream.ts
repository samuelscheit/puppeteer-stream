import {
	launch as puppeteerLaunch,
	LaunchOptions,
	Browser,
	Page,
} from "puppeteer-core";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Transform } from "stream";
import WebSocket, { WebSocketServer } from "ws";
import { IncomingMessage } from "http";
import { AddressInfo } from "net";

const extensionId = "jjndjgheafjngoipoacpjgeicjeomjli";
const extensionFiles = ["manifest.json", "options.html", "options.js", "background.js"];
let currentIndex = 0;
let port: number;
let cachedExtractedExtensionPath: string | undefined;

export type StreamLaunchOptions = Omit<LaunchOptions, "headless"> & {
	headless?: boolean | "new" | "shell";
	allowIncognito?: boolean;
	startDelay?: number;
	closeDelay?: number;
	extensionPath?: string;
};

export interface PuppeteerLauncher {
	launch: (options?: LaunchOptions) => Promise<Browser>;
	[key: string]: unknown;
}

export const wss: Promise<WebSocketServer> = new Promise((resolve, reject) => {
	const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	server.once("listening", () => {
		const address = server.address() as AddressInfo;
		port = address.port;
		resolve(server);
	});
	server.once("error", reject);
});

export function resolveExtensionPath(customPath?: string): string {
	const sourcePath = customPath || path.join(__dirname, "..", "extension");
	// Chrome cannot load unpacked extensions directly from Yarn PnP virtual zip archives
	const isPnpVirtualPath = "pnp" in process.versions || sourcePath.includes(".zip");
	if (!isPnpVirtualPath) {
		return sourcePath;
	}

	if (
		cachedExtractedExtensionPath &&
		fs.existsSync(path.join(cachedExtractedExtensionPath, "manifest.json"))
	) {
		return cachedExtractedExtensionPath;
	}

	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "puppeteer-stream-ext-"));
	for (const file of extensionFiles) {
		const srcFile = path.join(sourcePath, file);
		if (fs.existsSync(srcFile)) {
			fs.copyFileSync(srcFile, path.join(tempDir, file));
		}
	}
	cachedExtractedExtensionPath = tempDir;
	return tempDir;
}

export async function launch(opts?: StreamLaunchOptions): Promise<Browser>;
export async function launch(
	puppeteer: PuppeteerLauncher,
	opts?: StreamLaunchOptions
): Promise<Browser>;
export async function launch(
	arg1?: StreamLaunchOptions | PuppeteerLauncher,
	arg2?: StreamLaunchOptions
): Promise<Browser> {
	const hasCustomLauncher =
		typeof arg1 === "object" && arg1 !== null && typeof (arg1 as PuppeteerLauncher).launch === "function";

	const rawOpts: StreamLaunchOptions = hasCustomLauncher
		? arg2 || {}
		: (arg1 as StreamLaunchOptions) || {};

	const {
		allowIncognito,
		startDelay,
		closeDelay,
		extensionPath: customExtensionPath,
		headless,
		...restOpts
	} = rawOpts;

	const launchOpts: LaunchOptions = {
		...restOpts,
		args: [...(rawOpts.args || [])],
	};
	const args = launchOpts.args!;

	function addToArgs(arg: string, value?: string) {
		if (!value) {
			if (args.includes(arg)) return;
			args.push(arg);
			return;
		}
		let found = false;
		for (let i = 0; i < args.length; i++) {
			if (args[i].startsWith(arg)) {
				found = true;
				args[i] = args[i] + "," + value;
			}
		}
		if (!found) args.push(arg + value);
	}

	const extensionPath = resolveExtensionPath(customExtensionPath);
	const existingExtensions = Array.isArray(rawOpts.enableExtensions)
		? [...rawOpts.enableExtensions]
		: [];
	if (!existingExtensions.includes(extensionPath)) {
		existingExtensions.push(extensionPath);
	}
	launchOpts.enableExtensions = existingExtensions;
	launchOpts.pipe = true;

	addToArgs("--autoplay-policy=no-user-gesture-required");
	addToArgs("--auto-accept-this-tab-capture");
	addToArgs(`--allowlisted-extension-id=${extensionId}`);

	if (launchOpts.defaultViewport?.width && launchOpts.defaultViewport?.height) {
		const { width, height } = launchOpts.defaultViewport;
		if (!args.some((a) => a.startsWith("--window-size="))) {
			args.push(`--window-size=${width},${height}`);
		}
		if (!args.some((a) => a.startsWith("--ozone-override-screen-size="))) {
			args.push(`--ozone-override-screen-size=${width},${height}`);
		}
		// Ensure Chrome 136+ headless mode uses the requested resolution instead of 800x600 on Windows/macOS
		if (!args.some((a) => a.startsWith("--screen-info="))) {
			args.push(`--screen-info={0,0 ${width}x${height}}`);
		}
	}

	const isHeadless = headless === true || headless === "new" || headless === "shell";
	launchOpts.headless = isHeadless;

	if (isHeadless) {
		if (launchOpts.ignoreDefaultArgs !== true) {
			const ignoreArgs = Array.isArray(launchOpts.ignoreDefaultArgs)
				? [...launchOpts.ignoreDefaultArgs]
				: [];
			if (!ignoreArgs.includes("--mute-audio")) {
				ignoreArgs.push("--mute-audio");
			}
			launchOpts.ignoreDefaultArgs = ignoreArgs;
		}
	}

	// Ensure WebSocket server is listening and port is assigned before opening the extension page
	await wss;

	const browser: Browser = hasCustomLauncher
		? await (arg1 as PuppeteerLauncher).launch(launchOpts)
		: await puppeteerLaunch(launchOpts);

	// Delay to let Chrome initialize the unpacked extension
	const delayMs = startDelay ?? 250;
	if (delayMs > 0) {
		await new Promise((r) => setTimeout(r, delayMs));
	}

	if (allowIncognito) {
		const settings = await browser.newPage();
		await settings.goto(`chrome://extensions/?id=${extensionId}`);
		await settings.evaluate(() => {
			(document as any)
				.querySelector("extensions-manager")
				.shadowRoot.querySelector("#viewManager > extensions-detail-view.active")
				.shadowRoot.querySelector(
					"div#container.page-container > div.page-content > div#options-section extensions-toggle-row#allow-incognito"
				)
				.shadowRoot.querySelector("label#label input")
				.click();
		});
		await settings.close();
	}

	const optionsPage = await browser.newPage();
	await optionsPage.goto(`chrome-extension://${extensionId}/options.html#${port}`);

	const oldBrowserClose = browser.close;
	browser.close = async () => {
		if (browser.connected) {
			const pages = await browser.pages().catch(() => [] as Page[]);
			for (const page of pages) {
				if (!page.url().startsWith(`chrome-extension://${extensionId}/options.html`)) {
					await page.close().catch(() => {});
				}
			}
			const extensionPage = pages.find((page) =>
				page.url().startsWith(`chrome-extension://${extensionId}/options.html`)
			);
			if (extensionPage && !extensionPage.isClosed()) {
				await extensionPage
					.evaluate(async () => chrome.tabs.query({}))
					.catch(() => {});
			}
		}
		if (closeDelay) {
			await new Promise((r) => setTimeout(r, closeDelay));
		}
		await oldBrowserClose.call(browser);
	};

	return browser;
}

export type BrowserMimeType =
	| "video/webm"
	| "video/webm;codecs=vp8"
	| "video/webm;codecs=vp9"
	| "video/webm;codecs=vp8.0"
	| "video/webm;codecs=vp9.0"
	| "video/webm;codecs=vp8,opus"
	| "video/webm;codecs=vp8,pcm"
	| "video/WEBM;codecs=VP8,OPUS"
	| "video/webm;codecs=vp9,opus"
	| "video/webm;codecs=vp8,vp9,opus"
	| "video/webm;codecs=h264"
	| "video/webm;codecs=h264,opus"
	| "video/webm;codecs=av1"
	| "video/webm;codecs=av1,opus"
	| "audio/webm"
	| "audio/webm;codecs=opus"
	| "audio/webm;codecs=pcm"
	| "video/mp4"
	| "video/mp4;codecs=avc1"
	| "video/mp4;codecs=avc1,opus"
	| "video/mp4;codecs=avc1,mp4a.40.2"
	| "video/mp4;codecs=vp9,opus"
	| "video/mp4;codecs=vp9,mp4a.40.2"
	| "video/mp4;codecs=av01,opus"
	| "video/mp4;codecs=av01,mp4a.40.2"
	| (string & {});

export type Constraints = {
	mandatory?: MediaTrackConstraints;
	optional?: MediaTrackConstraints;
};

interface TabQueryOptions {
	active?: boolean;
	audible?: boolean;
	autoDiscardable?: boolean;
	currentWindow?: boolean;
	discarded?: boolean;
	groupId?: number;
	highlighted?: boolean;
	index?: number;
	lastFocusedWindow?: boolean;
	muted?: boolean;
	pinned?: boolean;
	status?: TabStatus;
	title?: string;
	url?: string | string[];
	windowId?: number;
	windowType?: WindowType;
}

type TabStatus = "unloaded" | "loading" | "complete";

type WindowType = "normal" | "popup" | "panel" | "app" | "devtools";

export interface getStreamOptions {
	audio: boolean;
	video: boolean;
	/**
	 * Route captured audio back to system speakers for real-time playback.
	 */
	audioPlayback?: boolean;
	videoConstraints?: Constraints;
	audioConstraints?: Constraints;
	mimeType?: BrowserMimeType;
	audioBitsPerSecond?: number;
	videoBitsPerSecond?: number;
	bitsPerSecond?: number;
	frameSize?: number;
	delay?: number;
	/**
	 * Tab query options to target the correct tab,
	 * see [Chrome's extensions documentation](https://developer.chrome.com/docs/extensions/reference/api/tabs#method-query) for more info.
	 */
	tabQuery?: TabQueryOptions;
	retry?: {
		each?: number;
		times?: number;
	};
	streamConfig?: {
		highWaterMarkMB?: number;
		immediateResume?: boolean;
		closeTimeout?: number;
	};
}

export async function getExtensionPage(browser: Browser): Promise<Page> {
	const extensionTarget = await browser.waitForTarget((target) => {
		return (
			target.type() === "page" &&
			target.url().startsWith(`chrome-extension://${extensionId}/options.html`)
		);
	});
	if (!extensionTarget) throw new Error("cannot load extension");

	const videoCaptureExtension = await extensionTarget.page();
	if (!videoCaptureExtension) throw new Error("cannot get page of extension");

	return videoCaptureExtension;
}

let mutex = false;
const queue: Array<() => void> = [];

function lock(): Promise<void> {
	return new Promise((res) => {
		if (!mutex) {
			mutex = true;
			res();
			return;
		}
		queue.push(res);
	});
}

function unlock(): void {
	const next = queue.shift();
	if (next) next();
	else mutex = false;
}

async function withLock<T>(fn: () => Promise<T>): Promise<T> {
	await lock();
	try {
		return await fn();
	} finally {
		unlock();
	}
}

export interface PuppeteerStream extends Transform {
	stop: () => Promise<void>;
}

export async function getStream(
	page: Page,
	opts: getStreamOptions
): Promise<PuppeteerStream> {
	if (!opts.audio && !opts.video) {
		throw new Error("At least audio or video must be true");
	}

	const streamOpts: getStreamOptions = {
		...opts,
		mimeType: opts.mimeType || (opts.video ? "video/webm" : "audio/webm"),
		frameSize: opts.frameSize ?? 20,
	};
	const retryPolicy = { each: 20, times: 3, ...streamOpts.retry };
	const closeTimeout = streamOpts.streamConfig?.closeTimeout ?? 5000;

	const browser = page.browser();
	const extension = await getExtensionPage(browser);

	const highWaterMarkMB = streamOpts.streamConfig?.highWaterMarkMB || 8;
	const index = currentIndex++;

	const tab = await withLock(async () => {
		await page.bringToFront();
		const tabs = await extension.evaluate(
			async (query) => chrome.tabs.query(query),
			streamOpts.tabQuery || { active: true }
		);
		return tabs[0];
	});

	if (!tab) {
		throw new Error("Cannot find tab, try providing your own tabQuery to getStream options");
	}

	const stream = new Transform({
		highWaterMark: 1024 * 1024 * highWaterMarkMB,
		transform(chunk, _encoding, callback) {
			callback(null, chunk);
		},
	}) as PuppeteerStream;

	const wsServer = await wss;
	let activeWs: WebSocket | undefined;
	let closed = false;
	let resolveStopped: (() => void) | undefined;
	const stoppedPromise = new Promise<void>((resolve) => {
		resolveStopped = resolve;
	});

	function finishStream() {
		if (!stream.destroyed && !stream.readableEnded && !stream.writableEnded) {
			stream.end();
		}
		resolveStopped?.();
	}

	function stopExtensionRecorder(): Promise<void> {
		if (!extension.isClosed() && extension.browser().connected) {
			return extension
				.evaluate((idx) => (globalThis as any).STOP_RECORDING(idx), index)
				.catch(() => {});
		}
		return Promise.resolve();
	}

	function close() {
		if (closed) return;
		closed = true;

		wsServer.off("connection", onConnection);
		page.off("close", close);
		stream.off("close", close);

		stopExtensionRecorder();

		if (!activeWs || activeWs.readyState === WebSocket.CLOSED) {
			finishStream();
		}
	}

	function onConnection(ws: WebSocket, req: IncomingMessage) {
		const url = new URL(`http://127.0.0.1:${port}${req.url}`);
		if (url.searchParams.get("index") !== index.toString()) return;

		activeWs = ws;
		wsServer.off("connection", onConnection);

		ws.on("message", (data) => {
			if (!stream.destroyed && !stream.writableEnded) {
				stream.write(data);
			}
		});

		ws.once("close", () => {
			finishStream();
			close();
		});
	}

	wsServer.on("connection", onConnection);
	page.on("close", close);
	stream.on("close", close);

	stream.stop = async () => {
		await stopExtensionRecorder();

		if (!activeWs || activeWs.readyState === WebSocket.CLOSED) {
			finishStream();
			close();
			return;
		}

		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				stoppedPromise,
				new Promise<void>((resolve) => {
					timer = setTimeout(() => {
						if (activeWs && activeWs.readyState === WebSocket.OPEN) {
							activeWs.close();
						}
						finishStream();
						resolve();
					}, closeTimeout);
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	};

	try {
		await withLock(async () => {
			await page.bringToFront();
			await assertExtensionLoaded(extension, retryPolicy);

			const extensions = await browser.extensions();
			const ext = extensions.get(extensionId);
			if (!ext) {
				throw new Error(`Could not find loaded extension ${extensionId}`);
			}
			await ext.triggerAction(page);

			await extension.evaluate(
				(settings) => (globalThis as any).START_RECORDING(settings),
				{ ...streamOpts, index, tabId: tab.id }
			);
		});
	} catch (err) {
		close();
		throw err;
	}

	return stream;
}

async function assertExtensionLoaded(
	ext: Page,
	opt: { each: number; times: number }
): Promise<void> {
	const wait = (ms: number) => new Promise((res) => setTimeout(res, ms));
	for (let currentTick = 0; currentTick < opt.times; currentTick++) {
		if (await ext.evaluate(() => typeof (globalThis as any).START_RECORDING === "function")) {
			return;
		}
		await wait(Math.pow(opt.each, currentTick));
	}
	throw new Error("Could not find START_RECORDING function in the browser context");
}
