const recorders: Record<number, MediaRecorder> = {};
const audioContexts: Record<number, AudioContext> = {};

export type RecordingOptions = {
	index: number;
	video: boolean;
	audio: boolean;
	audioPlayback?: boolean;
	frameSize: number;
	audioBitsPerSecond?: number;
	videoBitsPerSecond?: number;
	bitsPerSecond?: number;
	mimeType: string;
	videoConstraints?: chrome.tabCapture.MediaStreamConstraint;
	audioConstraints?: chrome.tabCapture.MediaStreamConstraint;
	delay?: number;
	tabId: number;
};

declare global {
	var START_RECORDING: (options: RecordingOptions) => Promise<void>;
	var STOP_RECORDING: (index: number) => Promise<void>;
}

const START_RECORDING = async ({
	index,
	video,
	audio,
	audioPlayback,
	frameSize,
	audioBitsPerSecond,
	videoBitsPerSecond,
	bitsPerSecond,
	mimeType,
	videoConstraints,
	audioConstraints,
	delay,
	tabId,
}: RecordingOptions) => {
	console.log(
		"[PUPPETEER_STREAM] START_RECORDING",
		JSON.stringify({
			index,
			video,
			audio,
			audioPlayback,
			frameSize,
			audioBitsPerSecond,
			videoBitsPerSecond,
			bitsPerSecond,
			mimeType,
			videoConstraints,
			audioConstraints,
			tabId,
		})
	);

	const port = window.location.hash.substring(1);
	const client = new WebSocket(`ws://127.0.0.1:${port}/?index=${index}`, []);

	await new Promise<void>((resolve, reject) => {
		if (client.readyState === WebSocket.OPEN) {
			resolve();
			return;
		}
		client.addEventListener("open", () => resolve(), { once: true });
		client.addEventListener(
			"error",
			() => reject(new Error(`WebSocket connection failed on port ${port}`)),
			{ once: true }
		);
		client.addEventListener(
			"close",
			() => reject(new Error(`WebSocket closed before opening on port ${port}`)),
			{ once: true }
		);
	});

	let stream: MediaStream;
	try {
		stream = await new Promise<MediaStream>((resolve, reject) => {
			chrome.tabCapture.capture(
				{
					audio,
					video,
					audioConstraints,
					videoConstraints,
				},
				(capturedStream) => {
					if (chrome.runtime.lastError || !capturedStream) {
						reject(
							new Error(
								chrome.runtime.lastError?.message ||
									"Failed to capture tab stream"
							)
						);
					} else {
						resolve(capturedStream);
					}
				}
			);
		});
	} catch (err) {
		if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
			client.close();
		}
		throw err;
	}

	// sometimes needed to sync audio and video
	if (delay) await new Promise((resolve) => setTimeout(resolve, delay));

	let audioCtx: AudioContext | undefined;
	let recorder: MediaRecorder;
	try {
		// Route captured audio back to speakers for real-time playback when requested
		if (audio && audioPlayback && stream.getAudioTracks().length > 0) {
			audioCtx = new AudioContext();
			const source = audioCtx.createMediaStreamSource(stream);
			source.connect(audioCtx.destination);
			audioContexts[index] = audioCtx;
		}

		recorder = new MediaRecorder(stream, {
			audioBitsPerSecond,
			videoBitsPerSecond,
			bitsPerSecond,
			mimeType,
		});
	} catch (err) {
		stream.getTracks().forEach((track) => track.stop());
		if (audioCtx) {
			audioCtx.close().catch(() => {});
			delete audioContexts[index];
		}
		if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
			client.close();
		}
		throw err;
	}

	// Serialize chunk conversions so WebSocket frames are always sent strictly in order
	let sendChain: Promise<void> = Promise.resolve();

	recorder.ondataavailable = (e) => {
		if (!e.data.size) return;
		sendChain = sendChain.then(async () => {
			try {
				const buffer = await e.data.arrayBuffer();
				if (client.readyState === WebSocket.OPEN) {
					client.send(buffer);
				}
			} catch {
				// Ignore errors if socket is already closing
			}
		});
	};

	recorders[index] = recorder;

	recorder.onerror = () => {
		if (recorder.state !== "inactive") {
			recorder.stop();
		}
	};

	recorder.onstop = () => {
		try {
			stream.getTracks().forEach((track) => track.stop());
		} catch {}

		if (audioCtx) {
			audioCtx.close().catch(() => {});
			delete audioContexts[index];
		}
		delete recorders[index];

		// Wait for all queued chunks (including the final flush from recorder.stop())
		// before closing the WebSocket.
		sendChain.finally(() => {
			if (client.readyState === WebSocket.OPEN) {
				client.close(1000, "recording stopped");
			}
		});
	};

	client.addEventListener("close", () => {
		if (recorder.state !== "inactive") {
			try {
				recorder.stop();
			} catch {}
		}
	});

	stream.onremovetrack = () => {
		if (recorder.state !== "inactive") {
			try {
				recorder.stop();
			} catch {}
		}
	};

	recorder.start(frameSize);
};

const STOP_RECORDING = async (index: number) => {
	console.log("[PUPPETEER_STREAM] STOP_RECORDING", index);
	const recorder = recorders[index];
	if (!recorder || recorder.state === "inactive") return;

	recorder.stop();
};

globalThis.START_RECORDING = START_RECORDING;
globalThis.STOP_RECORDING = STOP_RECORDING;
