import React, { useEffect, useRef, useState } from 'react';
import {
  Mic,
  MicOff,
  MonitorUp,
  Phone,
  PhoneOff,
  PictureInPicture2,
  RefreshCw,
  Video,
  VideoOff,
  Wifi,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { WebRTCCallManager } from '../lib/webrtc';
import { wsClient } from '../lib/wsClient';
import { useChatStore } from '../store/useChatStore';
import { Avatar } from './Avatar';

export const CallOverlay: React.FC = () => {
  const { activeCall, setActiveCall, pushToast } = useChatStore();
  const [muted, setMuted] = useState(false);
  const [camOff, setCamOff] = useState(false);
  const [screenSharing, setScreenSharing] = useState(false);
  const [quality, setQuality] = useState<'excellent' | 'good' | 'poor'>('excellent');
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  const localVideoRef = useRef<HTMLVideoElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);
  const rtcRef = useRef<WebRTCCallManager | null>(null);

  useEffect(() => {
    if (!activeCall) {
      rtcRef.current?.cleanup();
      rtcRef.current = null;
      setElapsedSeconds(0);
      return;
    }

    const mgr = new WebRTCCallManager();
    rtcRef.current = mgr;

    mgr.onLocalStream = (stream) => {
      if (localVideoRef.current) localVideoRef.current.srcObject = stream;
    };
    mgr.onRemoteStream = (stream) => {
      if (remoteVideoRef.current) remoteVideoRef.current.srcObject = stream;
    };
    mgr.onQualityUpdate = setQuality;
    mgr.onConnectionState = (state) => {
      if (state === 'connected') {
        setActiveCall({ ...activeCall, status: 'connected' });
      }
    };

    const startOutgoing = async () => {
      if (activeCall.direction === 'outgoing' && activeCall.peer) {
        try {
          await mgr.initLocalMedia(activeCall.callType);
          await mgr.createAndSendOffer(activeCall.callId, activeCall.peer.id);
        } catch (err) {
          pushToast({
            title: 'Call permission error',
            body: err instanceof Error ? err.message : 'Camera/microphone permission denied',
            tone: 'error',
          });
          void endCall('ended');
        }
      }
    };
    void startOutgoing();

    const unsub = wsClient.subscribeSignals(async (type, payload) => {
      if (String(payload.callId) !== activeCall.callId) return;

      if (type === 'call.accepted') {
        setActiveCall({ ...activeCall, status: 'connected' });
      } else if (type === 'call.rejected' || type === 'call.ended') {
        mgr.cleanup();
        setActiveCall(null);
      } else if (type === 'call.signal' && payload.signal) {
        const peerId = String(payload.fromUserId ?? activeCall.peer?.id ?? '');
        await mgr.handleIncomingSignal(
          activeCall.callId,
          peerId,
          payload.signal as { type: string; sdp?: string; candidate?: RTCIceCandidateInit },
        );
      }
    });

    return () => {
      unsub();
      mgr.cleanup();
    };
  }, [activeCall?.callId]);

  useEffect(() => {
    if (!activeCall || activeCall.status !== 'connected') return;
    const timer = window.setInterval(() => setElapsedSeconds((s) => s + 1), 1000);
    return () => window.clearInterval(timer);
  }, [activeCall?.status]);

  if (!activeCall) return null;

  const acceptIncoming = async () => {
    try {
      await rtcRef.current?.initLocalMedia(activeCall.callType);
      await apiFetch(`/api/v1/calls/${activeCall.callId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'active' }),
      });
      setActiveCall({ ...activeCall, status: 'connected' });
    } catch (err) {
      pushToast({
        title: 'Cannot answer call',
        body: err instanceof Error ? err.message : 'Microphone/camera access denied',
        tone: 'error',
      });
    }
  };

  const endCall = async (status: 'ended' | 'rejected') => {
    try {
      await apiFetch(`/api/v1/calls/${activeCall.callId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
    } catch {
      // ignore
    }
    rtcRef.current?.cleanup();
    setActiveCall(null);
  };

  const togglePiP = async () => {
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (remoteVideoRef.current && document.pictureInPictureEnabled) {
        await remoteVideoRef.current.requestPictureInPicture();
      }
    } catch {
      // PiP not supported or video not ready
    }
  };

  const durationText = `${String(Math.floor(elapsedSeconds / 60)).padStart(2, '0')}:${String(
    elapsedSeconds % 60,
  ).padStart(2, '0')}`;

  return (
    <div
      role="dialog"
      aria-label="Active call"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4"
    >
      <div className="relative flex h-[540px] w-full max-w-2xl flex-col justify-between overflow-hidden rounded-2xl border border-neutral-800 bg-[#101010] text-white shadow-2xl">
        {/* Remote video */}
        <video
          ref={remoteVideoRef}
          autoPlay
          playsInline
          className={`absolute inset-0 h-full w-full object-cover ${
            activeCall.callType === 'video' && activeCall.status === 'connected' ? 'opacity-100' : 'opacity-0'
          }`}
        />

        {/* Header Overlay */}
        <div className="relative z-10 flex items-center justify-between bg-gradient-to-b from-black/70 to-transparent p-5">
          <div>
            <div className="font-display text-lg font-semibold">
              {activeCall.peer?.displayName || 'Call'}
            </div>
            <div className="text-xs text-neutral-300 font-mono tabular-nums">
              {activeCall.status === 'ringing'
                ? activeCall.direction === 'incoming'
                  ? `Incoming ${activeCall.callType} call...`
                  : 'Ringing...'
                : durationText}
            </div>
          </div>

          <div className="flex items-center gap-2 text-xs">
            <Wifi
              className={`h-4 w-4 ${
                quality === 'excellent'
                  ? 'text-emerald-400'
                  : quality === 'good'
                    ? 'text-amber-400'
                    : 'text-red-400'
              }`}
            />
            <span className="capitalize text-neutral-300">{quality}</span>
          </div>
        </div>

        {/* Center Avatar when voice call or ringing */}
        {(activeCall.callType === 'voice' || activeCall.status !== 'connected') && (
          <div className="relative z-10 flex flex-col items-center justify-center">
            <Avatar src={activeCall.peer?.avatarUrl} name={activeCall.peer?.displayName || 'User'} size="xl" />
          </div>
        )}

        {/* Local video PIP */}
        {activeCall.callType === 'video' && (
          <video
            ref={localVideoRef}
            autoPlay
            muted
            playsInline
            className="absolute bottom-24 right-5 z-20 h-36 w-28 rounded-xl border border-neutral-700 bg-black object-cover shadow-lg"
          />
        )}

        {/* Controls Footer */}
        <div className="relative z-10 flex items-center justify-center gap-3 bg-gradient-to-t from-black/80 to-transparent p-6">
          {activeCall.direction === 'incoming' && activeCall.status === 'ringing' ? (
            <>
              <button
                type="button"
                onClick={() => void endCall('rejected')}
                className="flex h-12 items-center gap-2 rounded-full bg-red-600 px-6 text-sm font-semibold text-white hover:bg-red-700"
              >
                <PhoneOff className="h-4 w-4" /> Decline
              </button>
              <button
                type="button"
                onClick={() => void acceptIncoming()}
                className="flex h-12 items-center gap-2 rounded-full bg-emerald-600 px-6 text-sm font-semibold text-white hover:bg-emerald-700"
              >
                <Phone className="h-4 w-4" /> Accept
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
                onClick={() => {
                  const next = !muted;
                  setMuted(next);
                  rtcRef.current?.toggleMute(next);
                }}
                className={`flex h-11 w-11 items-center justify-center rounded-full ${
                  muted ? 'bg-red-600 text-white' : 'bg-white/15 text-white hover:bg-white/25'
                }`}
              >
                {muted ? <MicOff className="h-5 w-5" /> : <Mic className="h-5 w-5" />}
              </button>

              {activeCall.callType === 'video' && (
                <>
                  <button
                    type="button"
                    aria-label={camOff ? 'Enable camera' : 'Disable camera'}
                    onClick={() => {
                      const next = !camOff;
                      setCamOff(next);
                      rtcRef.current?.toggleCamera(next);
                    }}
                    className={`flex h-11 w-11 items-center justify-center rounded-full ${
                      camOff ? 'bg-red-600 text-white' : 'bg-white/15 text-white hover:bg-white/25'
                    }`}
                  >
                    {camOff ? <VideoOff className="h-5 w-5" /> : <Video className="h-5 w-5" />}
                  </button>

                  <button
                    type="button"
                    title="Switch camera"
                    onClick={() => void rtcRef.current?.switchCamera()}
                    className="flex h-11 w-11 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25"
                  >
                    <RefreshCw className="h-5 w-5" />
                  </button>

                  <button
                    type="button"
                    title="Share screen"
                    onClick={async () => {
                      const active = await rtcRef.current?.toggleScreenShare(!screenSharing);
                      setScreenSharing(Boolean(active));
                    }}
                    className={`flex h-11 w-11 items-center justify-center rounded-full ${
                      screenSharing ? 'bg-[#FF6B35] text-white' : 'bg-white/15 text-white hover:bg-white/25'
                    }`}
                  >
                    <MonitorUp className="h-5 w-5" />
                  </button>

                  <button
                    type="button"
                    title="Picture-in-Picture"
                    onClick={() => void togglePiP()}
                    className="flex h-11 w-11 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25"
                  >
                    <PictureInPicture2 className="h-5 w-5" />
                  </button>
                </>
              )}

              <button
                type="button"
                aria-label="End call"
                onClick={() => void endCall('ended')}
                className="flex h-11 items-center gap-2 rounded-full bg-red-600 px-5 text-sm font-semibold text-white hover:bg-red-700"
              >
                <PhoneOff className="h-4 w-4" /> End
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
