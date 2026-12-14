import { apiFetch } from './api';
import { wsClient } from './wsClient';

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export class WebRTCCallManager {
  private pc: RTCPeerConnection | null = null;
  private localStream: MediaStream | null = null;
  private remoteStream: MediaStream = new MediaStream();
  private screenStream: MediaStream | null = null;
  private currentFacingMode: 'user' | 'environment' = 'user';
  private pendingCandidates: RTCIceCandidateInit[] = [];
  private statsTimer: number | null = null;

  onRemoteStream?: (stream: MediaStream) => void;
  onLocalStream?: (stream: MediaStream) => void;
  onQualityUpdate?: (quality: 'excellent' | 'good' | 'poor') => void;
  onConnectionState?: (state: RTCPeerConnectionState) => void;

  async initLocalMedia(callType: 'voice' | 'video'): Promise<MediaStream> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Browser media devices API is not available in this context.');
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
      video: callType === 'video' ? { facingMode: this.currentFacingMode, width: { ideal: 1280 }, height: { ideal: 720 } } : false,
    });
    this.localStream = stream;
    this.onLocalStream?.(stream);
    return stream;
  }

  private async createPeerConnection(callId: string, peerUserId: string): Promise<RTCPeerConnection> {
    let iceServers: IceServerConfig[] = [{ urls: 'stun:stun.l.google.com:19302' }];
    try {
      const res = await apiFetch<{ iceServers: IceServerConfig[] }>('/api/v1/calls/ice-servers');
      if (Array.isArray(res.iceServers) && res.iceServers.length > 0) {
        iceServers = res.iceServers;
      }
    } catch {
      // fallback to default STUN
    }

    const pc = new RTCPeerConnection({ iceServers });
    this.pc = pc;

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        pc.addTrack(track, this.localStream);
      }
    }

    pc.ontrack = (event) => {
      for (const track of event.streams[0]?.getTracks() ?? [event.track]) {
        this.remoteStream.addTrack(track);
      }
      this.onRemoteStream?.(this.remoteStream);
    };

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        wsClient.send('call.signal', {
          callId,
          targetUserId: peerUserId,
          signal: { type: 'candidate', candidate: event.candidate.toJSON() },
        });
      }
    };

    pc.onconnectionstatechange = () => {
      this.onConnectionState?.(pc.connectionState);
      if (pc.connectionState === 'disconnected') {
        try {
          pc.restartIce();
        } catch {
          // ignore
        }
      }
    };

    this.startQualityMonitor(pc);
    return pc;
  }

  async createAndSendOffer(callId: string, peerUserId: string): Promise<void> {
    const pc = await this.createPeerConnection(callId, peerUserId);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    wsClient.send('call.signal', {
      callId,
      targetUserId: peerUserId,
      signal: { type: 'offer', sdp: offer.sdp },
    });
  }

  async handleIncomingSignal(
    callId: string,
    peerUserId: string,
    signal: { type: string; sdp?: string; candidate?: RTCIceCandidateInit },
  ): Promise<void> {
    if (signal.type === 'offer' && signal.sdp) {
      const pc = this.pc ?? (await this.createPeerConnection(callId, peerUserId));
      await pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp: signal.sdp }));
      await this.flushPendingCandidates(pc);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      wsClient.send('call.signal', {
        callId,
        targetUserId: peerUserId,
        signal: { type: 'answer', sdp: answer.sdp },
      });
    } else if (signal.type === 'answer' && signal.sdp && this.pc) {
      await this.pc.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: signal.sdp }));
      await this.flushPendingCandidates(this.pc);
    } else if (signal.type === 'candidate' && signal.candidate) {
      if (this.pc && this.pc.remoteDescription) {
        await this.pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
      } else {
        this.pendingCandidates.push(signal.candidate);
      }
    }
  }

  private async flushPendingCandidates(pc: RTCPeerConnection): Promise<void> {
    for (const c of this.pendingCandidates) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(c));
      } catch {
        // ignore stale ICE
      }
    }
    this.pendingCandidates = [];
  }

  toggleMute(muted: boolean): void {
    this.localStream?.getAudioTracks().forEach((t) => {
      t.enabled = !muted;
    });
  }

  toggleCamera(disabled: boolean): void {
    this.localStream?.getVideoTracks().forEach((t) => {
      t.enabled = !disabled;
    });
  }

  async switchCamera(): Promise<void> {
    if (!this.localStream || !this.pc) return;
    this.currentFacingMode = this.currentFacingMode === 'user' ? 'environment' : 'user';
    const newStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: this.currentFacingMode },
    });
    const newTrack = newStream.getVideoTracks()[0];
    if (!newTrack) return;

    const sender = this.pc.getSenders().find((s) => s.track?.kind === 'video');
    if (sender) {
      await sender.replaceTrack(newTrack);
    }
    this.localStream.getVideoTracks().forEach((t) => {
      t.stop();
      this.localStream?.removeTrack(t);
    });
    this.localStream.addTrack(newTrack);
    this.onLocalStream?.(this.localStream);
  }

  async toggleScreenShare(enable: boolean): Promise<boolean> {
    if (!this.pc) return false;
    if (enable) {
      const display = await navigator.mediaDevices.getDisplayMedia({ video: true });
      const track = display.getVideoTracks()[0];
      if (!track) return false;
      this.screenStream = display;
      const sender = this.pc.getSenders().find((s) => s.track?.kind === 'video');
      if (sender) {
        await sender.replaceTrack(track);
      }
      track.onended = () => {
        void this.toggleScreenShare(false);
      };
      return true;
    } else {
      this.screenStream?.getTracks().forEach((t) => t.stop());
      this.screenStream = null;
      const camTrack = this.localStream?.getVideoTracks()[0];
      const sender = this.pc.getSenders().find((s) => s.track?.kind === 'video');
      if (sender && camTrack) {
        await sender.replaceTrack(camTrack);
      }
      return false;
    }
  }

  private startQualityMonitor(pc: RTCPeerConnection): void {
    if (this.statsTimer !== null) window.clearInterval(this.statsTimer);
    this.statsTimer = window.setInterval(async () => {
      try {
        const stats = await pc.getStats();
        let rtt = 0;
        stats.forEach((report) => {
          if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.currentRoundTripTime) {
            rtt = Number(report.currentRoundTripTime);
          }
        });
        if (rtt === 0 || rtt < 0.12) this.onQualityUpdate?.('excellent');
        else if (rtt < 0.35) this.onQualityUpdate?.('good');
        else this.onQualityUpdate?.('poor');
      } catch {
        // ignore
      }
    }, 3000);
  }

  cleanup(): void {
    if (this.statsTimer !== null) {
      window.clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.localStream?.getTracks().forEach((t) => t.stop());
    this.screenStream?.getTracks().forEach((t) => t.stop());
    this.remoteStream.getTracks().forEach((t) => t.stop());
    this.pc?.close();
    this.pc = null;
    this.localStream = null;
    this.screenStream = null;
    this.remoteStream = new MediaStream();
    this.pendingCandidates = [];
  }
}
