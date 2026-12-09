export interface WebRtcBridgeConnection {
  pc: RTCPeerConnection;
  audioEl: HTMLAudioElement;
  close: () => void;
}

/**
 * Hand off a voice call to an external SmallWebRTC-compatible bridge (AMUSE_VOICE_BRIDGE_URL).
 * Negotiates an SDP offer/answer at POST <bridgeUrl>/offer and attaches the remote audio track.
 */
export async function connectWebRtcBridge(
  bridgeUrl: string,
  stream: MediaStream,
  opts: { chatId: number; voice: string; signal?: AbortSignal },
): Promise<WebRtcBridgeConnection> {
  if (typeof RTCPeerConnection === "undefined") {
    throw new Error("WebRTC is not supported in this browser");
  }
  const baseUrl = bridgeUrl.replace(/\/+$/, "");
  const pc = new RTCPeerConnection();
  const audioEl = new Audio();
  audioEl.autoplay = true;

  const close = () => {
    try {
      pc.close();
    } catch {
      // Ignore close errors during teardown.
    }
    try {
      audioEl.pause();
      audioEl.srcObject = null;
    } catch {
      // Ignore audio element teardown errors.
    }
  };

  try {
    for (const track of stream.getAudioTracks()) {
      pc.addTrack(track, stream);
    }
    pc.ontrack = (ev) => {
      audioEl.srcObject = ev.streams[0] ?? new MediaStream([ev.track]);
      void audioEl.play().catch(() => undefined);
    };

    const offer = await pc.createOffer({ offerToReceiveAudio: true });
    await pc.setLocalDescription(offer);

    const res = await fetch(`${baseUrl}/offer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sdp: offer.sdp,
        type: offer.type,
        chatId: opts.chatId,
        voice: opts.voice,
      }),
      signal: opts.signal,
    });

    if (!res.ok) {
      throw new Error(`Voice bridge rejected offer (${res.status})`);
    }
    const answer = (await res.json()) as { sdp?: string; type?: RTCSdpType };
    if (!answer?.sdp) {
      throw new Error("Voice bridge returned an invalid SDP answer");
    }
    await pc.setRemoteDescription(new RTCSessionDescription({ sdp: answer.sdp, type: answer.type ?? "answer" }));
    return { pc, audioEl, close };
  } catch (err) {
    close();
    throw err;
  }
}
