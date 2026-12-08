"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const puppeteerCore = require("puppeteer-core");

const {
	launch,
	getStream,
	wss,
	resolveExtensionPath,
} = require("../dist/PuppeteerStream");
const { getExecutablePath } = require("./_utils");

const TEST_PAGE_HTML = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>puppeteer-stream test fixture</title>
  <style>
    html, body { margin: 0; padding: 0; overflow: hidden; background: #102030; }
    canvas { display: block; width: 100vw; height: 100vh; }
  </style>
</head>
<body>
  <canvas id="c" width="1280" height="720"></canvas>
  <script>
    const canvas = document.getElementById("c");
    const ctx = canvas.getContext("2d");
    let frame = 0;
    function draw() {
      frame++;
      ctx.fillStyle = "hsl(" + ((frame * 4) % 360) + ", 70%, 40%)";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 72px sans-serif";
      ctx.fillText("FRAME " + frame, 80, 200);
      ctx.fillRect((frame * 15) % (canvas.width - 100), 350, 100, 100);
      requestAnimationFrame(draw);
    }
    draw();

    // Generate continuous audible sine tone via Web Audio API
    const audioCtx = new AudioContext();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = "sine";
    osc.frequency.value = 440;
    gain.gain.value = 0.25;
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    if (audioCtx.state === "suspended") {
      audioCtx.resume();
    }
  </script>
</body>
</html>`;

function hasBinary(name) {
	try {
		execFileSync("which", [name], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const HAS_FFPROBE = hasBinary("ffprobe");
const HAS_FFMPEG = hasBinary("ffmpeg");

function ffprobe(filePath) {
	const out = execFileSync(
		"ffprobe",
		[
			"-v",
			"error",
			"-show_streams",
			"-show_format",
			"-of",
			"json",
			filePath,
		],
		{ encoding: "utf8" }
	);
	return JSON.parse(out);
}

function parseMeanVolume(output) {
	const match = output.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
	return match ? Number(match[1]) : null;
}

function detectMeanVolume(filePath) {
	const proc = require("node:child_process").spawnSync(
		"ffmpeg",
		["-i", filePath, "-af", "volumedetect", "-f", "null", "-"],
		{ encoding: "utf8" }
	);
	return parseMeanVolume(proc.stderr || "");
}

function collectStreamToFile(stream, filePath) {
	return new Promise((resolve, reject) => {
		const file = fs.createWriteStream(filePath);
		let bytes = 0;
		stream.on("data", (chunk) => {
			bytes += chunk.length;
		});
		stream.on("error", reject);
		file.on("error", reject);
		file.on("finish", () => resolve(bytes));
		stream.pipe(file);
	});
}

function baseLaunchArgs() {
	const args = [];
	if (process.platform === "linux") {
		args.push("--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage");
	}
	return args;
}

describe("puppeteer-stream", () => {
	let httpServer;
	let fixtureUrl;
	let tmpDir;

	before(async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "puppeteer-stream-test-"));
		httpServer = http.createServer((_req, res) => {
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end(TEST_PAGE_HTML);
		});
		await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
		const { port } = httpServer.address();
		fixtureUrl = `http://127.0.0.1:${port}/`;
	});

	after(async () => {
		if (httpServer) {
			await new Promise((resolve) => httpServer.close(resolve));
		}
		const wsServer = await wss;
		await new Promise((resolve) => wsServer.close(resolve));
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	describe("unit checks", () => {
		it("binds WebSocket server to 127.0.0.1 on an ephemeral port (#159)", async () => {
			const wsServer = await wss;
			const addr = wsServer.address();
			assert.equal(typeof addr, "object");
			assert.equal(addr.address, "127.0.0.1");
			assert.ok(addr.port > 0 && addr.port <= 65535);
		});

		it("resolves default, custom, and virtual .zip extension paths (#209)", () => {
			const defaultPath = resolveExtensionPath();
			assert.ok(fs.existsSync(path.join(defaultPath, "manifest.json")));

			const customPath = path.join(tmpDir, "custom-ext");
			fs.mkdirSync(customPath, { recursive: true });
			assert.equal(resolveExtensionPath(customPath), customPath);

			// Simulate a Yarn PnP virtual archive path containing ".zip"
			const fakeZipPath = path.join(tmpDir, "fake-cache.zip", "extension");
			fs.mkdirSync(fakeZipPath, { recursive: true });
			for (const file of ["manifest.json", "options.html", "options.js", "background.js"]) {
				fs.copyFileSync(path.join(defaultPath, file), path.join(fakeZipPath, file));
			}
			const extracted = resolveExtensionPath(fakeZipPath);
			assert.notEqual(extracted, fakeZipPath);
			assert.ok(!extracted.includes(".zip"));
			assert.ok(fs.existsSync(path.join(extracted, "manifest.json")));
			assert.ok(fs.existsSync(path.join(extracted, "options.js")));
		});
	});

	describe("end-to-end Chrome recording", () => {
		let browser;

		before(async () => {
			const launchOpts = {
				executablePath: getExecutablePath(),
				headless: true,
				defaultViewport: {
					width: 1280,
					height: 720,
				},
				args: baseLaunchArgs(),
			};
			const snapshot = JSON.stringify(launchOpts);
			browser = await launch(launchOpts);
			// Ensure launch() did not mutate caller options
			assert.equal(JSON.stringify(launchOpts), snapshot);
		});

		after(async () => {
			if (browser) {
				await browser.close();
			}
		});

		it("records video + audio at requested 1280x720 resolution in headless mode (#195)", async () => {
			const page = await browser.newPage();
			await page.goto(fixtureUrl, { waitUntil: "load" });

			const outFile = path.join(tmpDir, "av-1280x720.webm");
			const stream = await getStream(page, {
				audio: true,
				video: true,
			});

			const fileDone = collectStreamToFile(stream, outFile);
			await new Promise((r) => setTimeout(r, 2500));
			await stream.stop();
			const bytes = await fileDone;

			assert.ok(bytes > 10_000, `expected >10KB recorded, got ${bytes}`);

			if (HAS_FFPROBE) {
				const info = ffprobe(outFile);
				const videoStream = info.streams.find((s) => s.codec_type === "video");
				const audioStream = info.streams.find((s) => s.codec_type === "audio");
				assert.ok(videoStream, "expected a video stream");
				assert.ok(audioStream, "expected an audio stream");
				assert.equal(videoStream.width, 1280, `expected width 1280, got ${videoStream.width}`);
				assert.equal(videoStream.height, 720, `expected height 720, got ${videoStream.height}`);
			}

			if (HAS_FFMPEG) {
				const meanDb = detectMeanVolume(outFile);
				assert.ok(
					meanDb !== null && meanDb > -45,
					`expected audible audio (> -45 dB), got ${meanDb} dB`
				);
			}

			await page.close();
		});

		it("flushes buffered tail data on stream.stop() even with large frameSize (#175)", async () => {
			const page = await browser.newPage();
			await page.goto(fixtureUrl, { waitUntil: "load" });

			const outFile = path.join(tmpDir, "large-framesize.webm");
			const stream = await getStream(page, {
				audio: true,
				video: true,
				frameSize: 60_000, // 60s: no periodic chunks fire during 1.5s recording
			});

			const fileDone = collectStreamToFile(stream, outFile);
			await new Promise((r) => setTimeout(r, 1500));
			await stream.stop();
			const bytes = await fileDone;

			assert.ok(bytes > 5_000, `expected flushed buffer >5KB, got ${bytes}`);
			if (HAS_FFPROBE) {
				const info = ffprobe(outFile);
				assert.ok(info.streams.some((s) => s.codec_type === "video"));
				assert.ok(info.streams.some((s) => s.codec_type === "audio"));
			}

			await page.close();
		});

		it("records audio-only stream (audio/webm;codecs=opus)", async () => {
			const page = await browser.newPage();
			await page.goto(fixtureUrl, { waitUntil: "load" });

			const outFile = path.join(tmpDir, "audio-only.webm");
			const stream = await getStream(page, {
				audio: true,
				video: false,
				mimeType: "audio/webm;codecs=opus",
			});

			const fileDone = collectStreamToFile(stream, outFile);
			await new Promise((r) => setTimeout(r, 1500));
			await stream.stop();
			const bytes = await fileDone;

			assert.ok(bytes > 2_000, `expected >2KB audio, got ${bytes}`);
			if (HAS_FFPROBE) {
				const info = ffprobe(outFile);
				assert.ok(info.streams.some((s) => s.codec_type === "audio"));
				assert.ok(!info.streams.some((s) => s.codec_type === "video"));
			}

			await page.close();
		});

		it("records MP4 with video/mp4;codecs=avc1,opus (#207)", async () => {
			const page = await browser.newPage();
			await page.goto(fixtureUrl, { waitUntil: "load" });

			const supported = await page.evaluate(() =>
				MediaRecorder.isTypeSupported("video/mp4;codecs=avc1,opus")
			);
			if (!supported) {
				await page.close();
				return;
			}

			const outFile = path.join(tmpDir, "avc1-opus.mp4");
			const stream = await getStream(page, {
				audio: true,
				video: true,
				mimeType: "video/mp4;codecs=avc1,opus",
			});

			const fileDone = collectStreamToFile(stream, outFile);
			await new Promise((r) => setTimeout(r, 1500));
			await stream.stop();
			const bytes = await fileDone;

			assert.ok(bytes > 5_000, `expected >5KB mp4, got ${bytes}`);
			if (HAS_FFPROBE) {
				const info = ffprobe(outFile);
				assert.ok(info.streams.some((s) => s.codec_type === "video"));
				assert.ok(info.streams.some((s) => s.codec_type === "audio"));
			}

			await page.close();
		});

		it("supports audioPlayback without AudioContext leaks and guards video-only (PR #211)", async () => {
			const page = await browser.newPage();
			await page.goto(fixtureUrl, { waitUntil: "load" });

			// Run 7 sequential recordings with audioPlayback: true (exceeds Chrome's 6 AudioContext limit if leaked)
			for (let i = 0; i < 7; i++) {
				const outFile = path.join(tmpDir, `playback-${i}.webm`);
				const stream = await getStream(page, {
					audio: true,
					video: false,
					audioPlayback: true,
				});
				const fileDone = collectStreamToFile(stream, outFile);
				await new Promise((r) => setTimeout(r, 400));
				await stream.stop();
				const bytes = await fileDone;
				assert.ok(bytes > 500, `iteration ${i}: expected >500 bytes, got ${bytes}`);
			}

			// Guard: audio: false + audioPlayback: true must NOT throw InvalidStateError
			const videoOnlyFile = path.join(tmpDir, "video-only-playback-flag.webm");
			const videoStream = await getStream(page, {
				audio: false,
				video: true,
				audioPlayback: true,
			});
			const videoDone = collectStreamToFile(videoStream, videoOnlyFile);
			await new Promise((r) => setTimeout(r, 800));
			await videoStream.stop();
			const videoBytes = await videoDone;
			assert.ok(videoBytes > 1_000, `expected >1KB video, got ${videoBytes}`);

			await page.close();
		});

		it("recovers cleanly from errors without mutex deadlock or listener leaks", async () => {
			const page = await browser.newPage();
			await page.goto(fixtureUrl, { waitUntil: "load" });

			await assert.rejects(
				() => getStream(page, { audio: false, video: false }),
				/At least audio or video must be true/
			);

			const listenersBefore = page.listenerCount("close");

			// Force MediaRecorder error inside extension while holding lock
			await assert.rejects(() =>
				getStream(page, {
					audio: true,
					video: true,
					mimeType: "video/nonexistent-bogus-codec",
				})
			);

			assert.equal(page.listenerCount("close"), listenersBefore);

			// Subsequent valid recording must succeed (proving mutex was unlocked)
			const outFile = path.join(tmpDir, "after-error.webm");
			const stream = await getStream(page, { audio: true, video: true });
			const fileDone = collectStreamToFile(stream, outFile);
			await new Promise((r) => setTimeout(r, 1000));
			await stream.stop();
			const bytes = await fileDone;
			assert.ok(bytes > 2_000);
			assert.equal(page.listenerCount("close"), listenersBefore);

			await page.close();
		});

		it("handles concurrent tabs and stream.destroy() cleanly", async () => {
			const page1 = await browser.newPage();
			const page2 = await browser.newPage();
			await Promise.all([
				page1.goto(fixtureUrl, { waitUntil: "load" }),
				page2.goto(fixtureUrl, { waitUntil: "load" }),
			]);

			const [stream1, stream2] = await Promise.all([
				getStream(page1, { audio: true, video: true }),
				getStream(page2, { audio: true, video: true }),
			]);

			const file1 = path.join(tmpDir, "concurrent-1.webm");
			const file2 = path.join(tmpDir, "concurrent-2.webm");
			const done1 = collectStreamToFile(stream1, file1);

			let bytes2 = 0;
			stream2.on("data", (c) => {
				bytes2 += c.length;
			});

			await new Promise((r) => setTimeout(r, 1500));
			stream2.destroy();
			await stream1.stop();
			const bytes1 = await done1;

			assert.ok(bytes1 > 2_000, `stream1 expected >2KB, got ${bytes1}`);
			assert.ok(bytes2 > 2_000, `stream2 expected >2KB, got ${bytes2}`);

			await page1.close();
			await page2.close();
		});
	});

	describe("launch option variants", () => {
		it("supports legacy headless: 'new', custom extensionPath, and custom launcher", async () => {
			const customExtDir = path.join(tmpDir, "copied-ext");
			fs.mkdirSync(customExtDir, { recursive: true });
			const srcExtDir = resolveExtensionPath();
			for (const file of ["manifest.json", "options.html", "options.js", "background.js"]) {
				fs.copyFileSync(path.join(srcExtDir, file), path.join(customExtDir, file));
			}

			const customLauncher = {
				launch: (opts) => puppeteerCore.launch(opts),
			};

			const browser = await launch(customLauncher, {
				executablePath: getExecutablePath(),
				headless: "new",
				extensionPath: customExtDir,
				args: baseLaunchArgs(),
			});

			try {
				const page = await browser.newPage();
				await page.goto(fixtureUrl, { waitUntil: "load" });

				const outFile = path.join(tmpDir, "custom-launcher.webm");
				const stream = await getStream(page, { audio: true, video: true });
				const fileDone = collectStreamToFile(stream, outFile);
				await new Promise((r) => setTimeout(r, 1000));
				await stream.stop();
				const bytes = await fileDone;
				assert.ok(bytes > 2_000);

				await page.close();
			} finally {
				await browser.close();
			}
		});
	});
});
