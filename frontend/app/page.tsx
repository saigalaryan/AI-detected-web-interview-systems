"use client";

import {
  Activity,
  AlertTriangle,
  Camera,
  CheckCircle2,
  CircleStop,
  ClipboardCheck,
  Lock,
  Maximize2,
  Mic,
  Play,
  Volume2,
  VolumeX,
  Radio,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { StoredReport } from "./sessionStore";
import { resolveSession, updateSessionStatus } from "./sessionStore";
import type { BrowserWindowWithAudio, SpeechRecognition, SpeechRecognitionResultEvent } from "./types";

type PermissionState = "idle" | "granted" | "denied";
type InterviewState = "setup" | "ready" | "connecting" | "live" | "interview" | "demo" | "ended";

type SignalSnapshot = {
  movement: number;
  brightness: number;
  faceSignal: number;
  audioLevel: number;
  attention: "steady" | "moving" | "low light" | "quiet" | "checking" | "flagged";
};

type TranscriptLine = {
  speaker: "AI" | "Candidate" | "System";
  text: string;
};

type ReportResponse = StoredReport;

type VisionResponse = {
  description: string;
};

type SideQuestionAction = {
  answer?: string;
  vision?: "camera" | "screen";
};

type RecordedAssessment = {
  topic: string;
  coverage: "strong" | "partial" | "weak" | "declined" | string;
  follow_up_needed: boolean;
  note: string;
};

// Narrow discriminated union for the Realtime function-call item shape we
// actually read off response.output_item.done — everything else on the
// item is ignored, per the "unknown stays unknown" rule (ground rule 8).
type RealtimeFunctionCallItem = {
  type: "function_call";
  call_id: string;
  name: string;
  arguments?: string;
};

// Phase 4: one entry per candidate turn, from the moment their speech ends
// to the moment the agent's response for that turn completes.
type TurnMetric = {
  turnIndex: number;
  candidateSpeechEndedAt: number;
  firstAgentAudioAt?: number;
  toolName?: string;
  toolMs?: number;
};

type LatencyReport = {
  turns: number;
  p50: number;
  p95: number;
  worst: number;
  toolTurns: number;
  avgToolMs: number;
  routerHitRate: number;
};

const BACKEND_URL = process.env.NEXT_PUBLIC_BACKEND_URL ?? "http://localhost:8000";
const REQUEST_TIMEOUT_MS = 28000;
const REALTIME_TIMEOUT_MS = 14000;

// demoQuestions[] and discoveryQuestions[] moved to the LEGACY archive at the
// bottom of this file — see "LEGACY: browser Web Speech fallback path".
// The live path no longer drives questions from a hardcoded array; the
// Realtime model sequences its own questions from DISCOVERY_INTERVIEW_GUIDE
// (backend/app/discovery_reference.py), injected via session instructions.

const sideQuestionAnswers = [
  {
    patterns: [
      "can you hear",
      "do you hear",
      "hear me",
      "hearing me",
      "am i audible",
      "i am audible",
      "audible",
      "can you listen",
      "are you listening",
      "listening to me",
      "is my mic",
      "microphone working",
      "mic working",
      "audio working",
      "voice clear",
      "sound clear",
    ],
    answer: "Yes, I can hear you. Please continue with your answer.",
  },
  {
    patterns: [
      "repeat",
      "say again",
      "what was the question",
      "come again",
      "could you repeat",
      "can you repeat",
      "please repeat",
      "i missed the question",
      "did not catch",
      "didn't catch",
    ],
    answer: "Sure, I will repeat it.",
  },
  {
    patterns: [
      "what do you mean",
      "explain the question",
      "clarify the question",
      "can you clarify",
      "could you clarify",
      "rephrase",
      "simplify the question",
      "give an example",
    ],
    answer: "I mean how you would approach the situation in a real project discovery call.",
  },
  {
    patterns: [
      "how much time",
      "time left",
      "how many questions",
      "which question",
      "what question number",
      "are we done",
      "is interview over",
      "can i pause",
      "can we pause",
    ],
    answer: "You are still in the interview. I will wait for your current answer before moving ahead.",
  },
  {
    patterns: [
      "are you ai",
      "are you a bot",
      "who are you",
      "is this recorded",
      "are you recording",
      "can you access",
      "what data",
      "privacy",
    ],
    answer: "This is an AI interview assistant. It uses your camera and microphone during the session to run the interview.",
  },
];

const initialSignals: SignalSnapshot = {
  movement: 0,
  brightness: 0,
  faceSignal: 0,
  audioLevel: 0,
  attention: "checking",
};

export default function InterviewRoom() {
  const [candidateName, setCandidateName] = useState("");
  const [role, setRole] = useState("Discovery Intake");
  const [sessionId, setSessionId] = useState("");
  const [durationMinutes, setDurationMinutes] = useState(30);
  const [maxQuestions, setMaxQuestions] = useState(8);
  const [linkValid, setLinkValid] = useState(true);
  // Phase 6: null while the token is still being resolved against the
  // server, so the "invalid link" screen doesn't flash before the request
  // returns. Holds the backend's specific detail string on failure (expired
  // vs invalid vs already-completed all read differently).
  const [linkChecking, setLinkChecking] = useState(true);
  const [linkError, setLinkError] = useState("");
  const [instructionsAccepted, setInstructionsAccepted] = useState(false);
  const [permission, setPermission] = useState<PermissionState>("idle");
  const [fullscreenReady, setFullscreenReady] = useState(false);
  const [state, setState] = useState<InterviewState>("setup");
  const [signals, setSignals] = useState<SignalSnapshot>(initialSignals);
  const [turnNumber, setTurnNumber] = useState(1);
  const [isThinking, setIsThinking] = useState(false);
  const [isSpeakingAi, setIsSpeakingAi] = useState(false);
  const [voiceEnabled, setVoiceEnabled] = useState(true);
  const [integrityWarnings, setIntegrityWarnings] = useState<string[]>([]);
  const [securityLocked, setSecurityLocked] = useState(false);
  const [secondsRemaining, setSecondsRemaining] = useState(30 * 60);
  const [report, setReport] = useState<ReportResponse | null>(null);
  const [transcript, setTranscript] = useState<TranscriptLine[]>([
    {
      speaker: "System",
      text: "Waiting for candidate consent and device permissions.",
    },
  ]);
  const [error, setError] = useState("");

  // Phase 6: the raw signed token from the URL, kept (not just the resolved
  // session id) because /api/realtime/session and /api/sessions/{id}/status
  // both need to re-prove identity, not just state which session this is.
  const interviewToken = useRef("");

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const cameraStream = useRef<MediaStream | null>(null);
  const screenStream = useRef<MediaStream | null>(null);
  const visionMonitorActive = useRef(false);
  const visionMonitorTimer = useRef(0);
  const visionMonitorInFlight = useRef(false);
  const visionMonitorNextSource = useRef<"camera" | "screen">("camera");
  const latestVision = useRef<{
    camera?: string;
    screen?: string;
    cameraAt?: number;
    screenAt?: number;
  }>({});
  const processedMicStream = useRef<MediaStream | null>(null);
  const micProcessingContext = useRef<AudioContext | null>(null);
  const micGateAnimation = useRef(0);
  const micNoiseFloorDb = useRef(-62);
  const realtimeInputTracks = useRef<MediaStreamTrack[]>([]);
  const remoteAudioContext = useRef<AudioContext | null>(null);
  const remoteAudioAnalyser = useRef<AnalyserNode | null>(null);
  const remoteAudioMonitorAnimation = useRef(0);
  const remoteAudioLevelDb = useRef(-100);
  const remoteSilenceStartedAt = useRef(0);
  const isSpeakingAiRef = useRef(false);
  const candidateInputOpen = useRef(false);
  const realtimeResponseInProgress = useRef(false);
  const candidateSpeechStartedAt = useRef(0);
  const responseRequestedForCurrentTurn = useRef(false);
  const candidateResponseTimer = useRef(0);
  const pendingCandidateTranscript = useRef("");
  const candidateTranscriptParts = useRef<string[]>([]);
  // LEGACY refs: only read/written by the archived browser-speech path at the
  // bottom of this file. Left declared (rather than physically relocated)
  // because React hooks must stay inside the component body; see the
  // "LEGACY: browser Web Speech fallback path" block at the bottom.
  // const discoveryQuestionIndex = useRef(0);
  // const currentSpeech = useRef<SpeechSynthesisUtterance | null>(null);
  // const browserRecognition = useRef<SpeechRecognition | null>(null);
  // const browserRecognitionActive = useRef(false);
  // const lastSpokenAiText = useRef(""); -- read only by the retired
  //   isLikelyAiEcho() word-overlap heuristic (Phase 3); WebRTC's own echo
  //   cancellation supersedes it now that real audio is doing the listening.
  const ignoreTranscriptUntil = useRef(0);
  const lastAcceptedCandidateText = useRef("");
  const lastAcceptedCandidateAt = useRef(0);
  const lastHandledSideQuestion = useRef("");
  const lastHandledSideQuestionAt = useRef(0);
  const candidateTurnStartedAt = useRef(0);
  const lastCandidateSpeechAt = useRef(0);
  const lastCandidateTranscriptAt = useRef(0);
  const candidateAudioLevel = useRef(0);
  const peerConnection = useRef<RTCPeerConnection | null>(null);
  const dataChannel = useRef<RTCDataChannel | null>(null);
  // Phase 2: live assessments recorded by the model's record_answer_assessment
  // tool calls, and hit/miss counters for the deterministic side-question
  // router fast path.
  const assessments = useRef<RecordedAssessment[]>([]);
  const routerHits = useRef(0);
  const routerMisses = useRef(0);
  // Phase 4: latency instrumentation. metrics holds one completed
  // TurnMetric per candidate turn; currentTurnMetric is the one being built.
  const metrics = useRef<TurnMetric[]>([]);
  const currentTurnMetric = useRef<TurnMetric | null>(null);
  // Phase 3: barge-in. Tracks the conversation item id of the assistant
  // response currently producing audio, and the timestamp of its first
  // audio delta (used to estimate how much of it actually played when the
  // candidate interrupts).
  const activeAssistantItemId = useRef<string | null>(null);
  const activeAssistantAudioStartedAt = useRef(0);
  const bargeInTimer = useRef(0);
  const fullTranscriptRef = useRef<TranscriptLine[]>([
    {
      speaker: "System",
      text: "Waiting for candidate consent and device permissions.",
    },
  ]);
  const demoIndex = useRef(0);
  const tabSwitchCount = useRef(0);
  const fullscreenExitCount = useRef(0);
  const silenceSeconds = useRef(0);
  const movementSpikeCount = useRef(0);
  const liveTranscriptBuffer = useRef("");

  const setAiSpeaking = (speaking: boolean) => {
    isSpeakingAiRef.current = speaking;
    realtimeResponseInProgress.current = speaking;
    setIsSpeakingAi(speaking);
  };

  useEffect(() => {
    // Phase 6: the link now carries a signed token, not editable query
    // params. duration_minutes/max_questions/candidate_name all come back
    // from the server's own session row (POST /api/sessions/resolve) —
    // editing the URL cannot change any of them, because none of them are
    // in the URL anymore.
    const params = new URLSearchParams(window.location.search);
    const token = params.get("token");
    if (!token) {
      setLinkValid(false);
      setLinkChecking(false);
      setLinkError("This interview link is missing its access token.");
      return;
    }

    interviewToken.current = token;
    resolveSession(token)
      .then((config) => {
        setSessionId(config.id);
        setCandidateName(config.candidateName || "Assigned candidate");
        setRole(config.role || "Assigned role");
        setDurationMinutes(config.durationMinutes);
        setMaxQuestions(config.maxQuestions);
        setSecondsRemaining(config.durationMinutes * 60);
        setLinkValid(true);
      })
      .catch((err) => {
        setLinkValid(false);
        setLinkError(err instanceof Error ? err.message : "This interview link could not be verified.");
      })
      .finally(() => setLinkChecking(false));
  }, []);

  const currentQuestion = useMemo(() => {
    return [...transcript].reverse().find((line) => line.speaker === "AI")?.text;
  }, [transcript]);

  useEffect(() => {
    return () => {
      closeRealtimeSession();
      stopMicProcessing();
      cameraStream.current?.getTracks().forEach((track) => track.stop());
    };
  }, []);

  useEffect(() => {
    if (!videoRef.current || !cameraStream.current) return;
    const video = videoRef.current;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    let previous: Uint8ClampedArray | null = null;
    let animation = 0;

    const sample = () => {
      if (video.videoWidth && video.videoHeight && ctx) {
        canvas.width = 160;
        canvas.height = 90;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const frame = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let diff = 0;
        let brightness = 0;
        let centerEnergy = 0;

        for (let i = 0; i < frame.length; i += 4) {
          const light = (frame[i] + frame[i + 1] + frame[i + 2]) / 3;
          brightness += light;
          if (previous) diff += Math.abs(light - previous[i]);

          const pixel = i / 4;
          const x = pixel % canvas.width;
          const y = Math.floor(pixel / canvas.width);
          if (x > 28 && x < 68 && y > 8 && y < 46) centerEnergy += light;
        }

        const pixels = frame.length / 4;
        const movement = Math.min(100, previous ? (diff / pixels) * 1.65 : 0);
        const lightScore = Math.round((brightness / pixels / 255) * 100);
        const faceSignal = Math.round((centerEnergy / (40 * 38) / 255) * 100);

        setSignals((current) => {
          const attention =
            lightScore < 22
              ? "low light"
              : current.audioLevel < 4 && (state === "interview" || state === "live")
                ? "quiet"
                : movement > 10
                  ? "moving"
                  : "steady";

          return {
            movement: Math.round(movement),
            brightness: lightScore,
            faceSignal,
            audioLevel: current.audioLevel,
            attention,
          };
        });
        if ((state === "interview" || state === "live") && movement > 34) {
          movementSpikeCount.current += 1;
          if (movementSpikeCount.current % 25 === 0) {
            registerIntegrityWarning("Integrity flag: repeated suspicious movement spikes.");
          }
        }
        previous = new Uint8ClampedArray(frame);
      }
      animation = requestAnimationFrame(sample);
    };

    animation = requestAnimationFrame(sample);
    return () => cancelAnimationFrame(animation);
  }, [permission, state]);

  useEffect(() => {
    if (state !== "interview" && state !== "live") return;
    const timer = window.setInterval(() => {
      setSecondsRemaining((current) => {
        if (current <= 1) {
          window.clearInterval(timer);
          finishInterview("Time limit reached.");
          return 0;
        }
        return current - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [state]);

  useEffect(() => {
    if (state !== "interview" && state !== "live") return;
    const timer = window.setInterval(() => {
      if (signals.audioLevel < 3) silenceSeconds.current += 5;
      else silenceSeconds.current = 0;
      if (silenceSeconds.current >= 45) {
        registerIntegrityWarning("Integrity flag: long silence detected.");
        silenceSeconds.current = 0;
      }
      if (signals.faceSignal < 10) {
        registerIntegrityWarning("Integrity flag: candidate face not clearly visible.");
      }
    }, 5000);
    return () => window.clearInterval(timer);
  }, [state, signals.audioLevel, signals.faceSignal]);

  useEffect(() => {
    const registerWarning = (message: string) => {
      if (state !== "interview" && state !== "live" && state !== "connecting") return;
      registerIntegrityWarning(message);
      addTranscript("System", message);
    };

    const onVisibility = () => {
      if (!document.hidden && document.hasFocus()) return;
      tabSwitchCount.current += 1;
      registerWarning(`Integrity flag: tab or window changed (${tabSwitchCount.current}).`);
      if (tabSwitchCount.current >= 3) {
        setSecurityLocked(true);
        registerWarning("Interview locked after repeated tab or window changes.");
        finishInterview("Interview locked after repeated tab or window changes.");
      }
    };

    const onFullscreen = () => {
      const active = Boolean(document.fullscreenElement);
      setFullscreenReady(active);
      if (!active && (state === "interview" || state === "live" || state === "connecting")) {
        fullscreenExitCount.current += 1;
        registerWarning(`Integrity flag: fullscreen exited (${fullscreenExitCount.current}/3).`);
        if (fullscreenExitCount.current >= 3) {
          setSecurityLocked(true);
          registerWarning("Interview locked after fullscreen was exited 3 times.");
          finishInterview("Interview locked after fullscreen was exited 3 times.");
        }
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    document.addEventListener("fullscreenchange", onFullscreen);
    window.addEventListener("blur", onVisibility);

    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("fullscreenchange", onFullscreen);
      window.removeEventListener("blur", onVisibility);
    };
  }, [state]);

  const addTranscript = (speaker: TranscriptLine["speaker"], text: string) => {
    const line = { speaker, text };
    fullTranscriptRef.current = [...fullTranscriptRef.current, line];
    setTranscript((lines) => [...lines.slice(-12), line]);
  };

  const registerIntegrityWarning = (message: string) => {
    // Phase 6: no more localStorage echo per warning. Integrity events are
    // persisted to Postgres in bulk at finishInterview() (see
    // persist_report_data() in backend/app/main.py), same as the transcript
    // and assessments — there is no live per-event push endpoint for these.
    setIntegrityWarnings((current) => [message, ...current].slice(0, 8));
  };

  const postJson = async <T,>(path: string, payload: object): Promise<T> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(`${BACKEND_URL}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!response.ok) throw new Error(await response.text());
      return (await response.json()) as T;
    } finally {
      window.clearTimeout(timer);
    }
  };

  const captureVideoFrame = async (source: "camera" | "screen") => {
    let stream = source === "camera" ? cameraStream.current : screenStream.current;
    if (source === "screen" && !stream) {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 2 },
        audio: false,
      });
      screenStream.current = stream;
      stream.getVideoTracks()[0]?.addEventListener("ended", () => {
        screenStream.current = null;
        latestVision.current.screen = undefined;
        latestVision.current.screenAt = undefined;
      });
    }
    const track = stream?.getVideoTracks()[0];
    if (!stream || !track || track.readyState !== "live") {
      throw new Error(`${source === "screen" ? "Screen share" : "Camera"} is not available.`);
    }

    const video = document.createElement("video");
    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    await video.play();
    await new Promise((resolve) => window.setTimeout(resolve, 180));

    const canvas = document.createElement("canvas");
    const width = Math.min(video.videoWidth || 960, 960);
    const height = Math.round(width * ((video.videoHeight || 540) / (video.videoWidth || 960)));
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d")?.drawImage(video, 0, 0, width, height);
    video.pause();
    video.srcObject = null;
    return canvas.toDataURL("image/jpeg", 0.62);
  };

  const updateVisionDescription = async (source: "camera" | "screen") => {
    const image_data_url = await captureVideoFrame(source);
    const result = await postJson<VisionResponse>("/api/vision/describe", {
      image_data_url,
      source,
      // Phase 8: rate-limiting key on the backend (check_vision_rate_limit).
      session_id: sessionId,
    });
    const now = Date.now();
    if (source === "camera") {
      latestVision.current.camera = result.description;
      latestVision.current.cameraAt = now;
    } else {
      latestVision.current.screen = result.description;
      latestVision.current.screenAt = now;
    }
    return result.description;
  };

  const describeVisualSource = async (source: "camera" | "screen") => {
    try {
      const now = Date.now();
      const cachedDescription = source === "camera" ? latestVision.current.camera : latestVision.current.screen;
      const cachedAt = source === "camera" ? latestVision.current.cameraAt : latestVision.current.screenAt;
      if (cachedDescription && cachedAt && now - cachedAt < 15000) return cachedDescription;
      return await updateVisionDescription(source);
    } catch (err) {
      return err instanceof Error ? err.message : `Could not inspect the ${source}.`;
    }
  };

  const scheduleVisionMonitor = (delayMs = 5200) => {
    if (!visionMonitorActive.current) return;
    if (visionMonitorTimer.current) window.clearTimeout(visionMonitorTimer.current);
    visionMonitorTimer.current = window.setTimeout(runVisionMonitor, delayMs);
  };

  const runVisionMonitor = async () => {
    if (!visionMonitorActive.current || visionMonitorInFlight.current) {
      scheduleVisionMonitor();
      return;
    }

    const hasCamera = cameraStream.current?.getVideoTracks().some((track) => track.readyState === "live");
    if (!hasCamera) {
      scheduleVisionMonitor(1800);
      return;
    }

    const hasScreen = screenStream.current?.getVideoTracks().some((track) => track.readyState === "live");
    const source = hasScreen && visionMonitorNextSource.current === "screen" ? "screen" : "camera";
    visionMonitorNextSource.current = hasScreen && source === "camera" ? "screen" : "camera";
    visionMonitorInFlight.current = true;
    try {
      await updateVisionDescription(source);
    } catch {
      // Vision monitoring is opportunistic; direct user questions still report errors.
    } finally {
      visionMonitorInFlight.current = false;
      scheduleVisionMonitor(source === "screen" ? 6500 : 4800);
    }
  };

  const startVisionMonitoring = () => {
    visionMonitorActive.current = true;
    scheduleVisionMonitor(250);
  };

  const stopVisionMonitoring = () => {
    visionMonitorActive.current = false;
    visionMonitorInFlight.current = false;
    if (visionMonitorTimer.current) {
      window.clearTimeout(visionMonitorTimer.current);
      visionMonitorTimer.current = 0;
    }
  };

  const closeRealtimeSession = () => {
    stopVisionMonitoring();
    if (candidateResponseTimer.current) {
      window.clearTimeout(candidateResponseTimer.current);
      candidateResponseTimer.current = 0;
    }
    stopRemoteAudioMonitor();
    candidateInputOpen.current = false;
    realtimeResponseInProgress.current = false;
    candidateSpeechStartedAt.current = 0;
    responseRequestedForCurrentTurn.current = false;
    pendingCandidateTranscript.current = "";
    candidateTranscriptParts.current = [];
    ignoreTranscriptUntil.current = 0;
    activeAssistantItemId.current = null;
    activeAssistantAudioStartedAt.current = 0;
    if (bargeInTimer.current) {
      window.clearTimeout(bargeInTimer.current);
      bargeInTimer.current = 0;
    }
    lastAcceptedCandidateText.current = "";
    lastAcceptedCandidateAt.current = 0;
    lastHandledSideQuestion.current = "";
    lastHandledSideQuestionAt.current = 0;
    candidateTurnStartedAt.current = 0;
    lastCandidateSpeechAt.current = 0;
    lastCandidateTranscriptAt.current = 0;
    candidateAudioLevel.current = 0;
    realtimeInputTracks.current = [];
    dataChannel.current?.close();
    peerConnection.current?.close();
    dataChannel.current = null;
    peerConnection.current = null;
    audioRef.current?.pause();
    audioRef.current = null;
    screenStream.current?.getTracks().forEach((track) => track.stop());
    screenStream.current = null;
    latestVision.current = {};
    liveTranscriptBuffer.current = "";
    setAiSpeaking(false);
  };

  const openCandidateInput = () => {
    const now = performance.now();
    candidateInputOpen.current = true;
    responseRequestedForCurrentTurn.current = false;
    candidateSpeechStartedAt.current = now;
    candidateTurnStartedAt.current = now;
    lastCandidateSpeechAt.current = now;
    lastCandidateTranscriptAt.current = 0;
    pendingCandidateTranscript.current = "";
    candidateTranscriptParts.current = [];
    remoteSilenceStartedAt.current = 0;
    setAiSpeaking(false);
    // Realtime audio input is always-on once the peer connection is live;
    // there is no browser-recognition session to (re)start here anymore.
    // See "LEGACY: browser Web Speech fallback path" at the bottom of this
    // file for stopBrowserRecognition/startBrowserRecognition/finishAiSpeech/
    // selectHumanizedVoice/speakExactQuestion, superseded by the Realtime
    // WebRTC path (startRealtimeInterview / handleRealtimeEvent below).
  };

  const stopRemoteAudioMonitor = () => {
    if (remoteAudioMonitorAnimation.current) {
      cancelAnimationFrame(remoteAudioMonitorAnimation.current);
      remoteAudioMonitorAnimation.current = 0;
    }
    remoteAudioContext.current?.close().catch(() => undefined);
    remoteAudioContext.current = null;
    remoteAudioAnalyser.current = null;
    remoteAudioLevelDb.current = -100;
    remoteSilenceStartedAt.current = 0;
  };

  const startRemoteAudioMonitor = (stream: MediaStream) => {
    stopRemoteAudioMonitor();
    const AudioContextClass = window.AudioContext || (window as BrowserWindowWithAudio).webkitAudioContext;
    if (!AudioContextClass) return;

    const context = new AudioContextClass();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.65;
    source.connect(analyser);
    remoteAudioContext.current = context;
    remoteAudioAnalyser.current = analyser;

    const samples = new Uint8Array(analyser.fftSize);
    const tick = () => {
      analyser.getByteTimeDomainData(samples);
      let sum = 0;
      samples.forEach((sample) => {
        const centered = (sample - 128) / 128;
        sum += centered * centered;
      });
      const rms = Math.sqrt(sum / samples.length);
      remoteAudioLevelDb.current = 20 * Math.log10(Math.max(rms, 0.00001));
      remoteAudioMonitorAnimation.current = requestAnimationFrame(tick);
    };
    tick();
  };

  const stopMicProcessing = () => {
    if (micGateAnimation.current) {
      cancelAnimationFrame(micGateAnimation.current);
      micGateAnimation.current = 0;
    }
    processedMicStream.current?.getTracks().forEach((track) => track.stop());
    processedMicStream.current = null;
    micProcessingContext.current?.close().catch(() => undefined);
    micProcessingContext.current = null;
    micNoiseFloorDb.current = -62;
  };

  const startInterview = async () => {
    await startRealtimeInterview();
  };

  // Phase 4: p50/p95 (not just the mean) over per-turn response latency —
  // candidate-speech-ended to first-agent-audio. The tail is what makes a
  // real caller give up on a slow assistant; an average hides exactly that
  // tail. Nearest-rank percentile, which is simple and adequate at the turn
  // counts a single interview produces (tens, not thousands).
  const percentile = (sortedMs: number[], p: number) => {
    if (!sortedMs.length) return 0;
    const index = Math.min(sortedMs.length - 1, Math.max(0, Math.ceil((p / 100) * sortedMs.length) - 1));
    return sortedMs[index];
  };

  const latencyReport = (): LatencyReport => {
    const latenciesMs = metrics.current
      .filter((turn) => typeof turn.firstAgentAudioAt === "number")
      .map((turn) => (turn.firstAgentAudioAt as number) - turn.candidateSpeechEndedAt)
      .sort((a, b) => a - b);
    const toolTurns = metrics.current.filter((turn) => turn.toolName).length;
    const toolMsList = metrics.current
      .filter((turn) => typeof turn.toolMs === "number")
      .map((turn) => turn.toolMs as number);
    const avgToolMs = toolMsList.length
      ? Math.round(toolMsList.reduce((sum, value) => sum + value, 0) / toolMsList.length)
      : 0;
    const routerTotal = routerHits.current + routerMisses.current;

    return {
      turns: metrics.current.length,
      p50: Math.round(percentile(latenciesMs, 50)),
      p95: Math.round(percentile(latenciesMs, 95)),
      worst: latenciesMs.length ? Math.round(latenciesMs[latenciesMs.length - 1]) : 0,
      toolTurns,
      avgToolMs,
      routerHitRate: routerTotal ? routerHits.current / routerTotal : 0,
    };
  };

  const finishInterview = async (reason = "Interview ended.") => {
    if (state === "ended" && report) return;
    closeRealtimeSession();
    stopMicProcessing();
    cameraStream.current?.getTracks().forEach((track) => track.stop());
    if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
    setState("ended");
    addTranscript("System", reason);
    setIsThinking(true);
    const latency = latencyReport();
    try {
      const generated = await postJson<ReportResponse>("/api/interview/report", {
        candidate_name: candidateName,
        role,
        transcript: fullTranscriptRef.current,
        integrity_warnings: integrityWarnings,
        assessments: assessments.current,
        // Phase 6: lets the backend persist transcript/integrity/assessments
        // under this session and mark it completed (persist_report_data()).
        session_id: sessionId,
      });
      setReport(generated);
      if (sessionId && interviewToken.current) {
        updateSessionStatus(sessionId, interviewToken.current, securityLocked ? "locked" : "completed").catch(
          () => undefined
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not generate interview report.");
    } finally {
      setIsThinking(false);
    }
    if (sessionId) {
      // Best-effort: metrics are diagnostic, not part of the candidate-facing
      // flow, so a failure here should never surface as a user-facing error.
      postJson("/api/session/metrics", {
        session_id: sessionId,
        turns: latency.turns,
        p50: latency.p50,
        p95: latency.p95,
        worst: latency.worst,
        tool_turns: latency.toolTurns,
        avg_tool_ms: latency.avgToolMs,
        router_hit_rate: latency.routerHitRate,
      }).catch(() => undefined);
    }
  };

  const requestPermissions = async () => {
    setError("");
    try {
      closeRealtimeSession();
      stopMicProcessing();
      cameraStream.current?.getTracks().forEach((track) => track.stop());

      const media = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          facingMode: "user",
        },
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: 48000,
          sampleSize: 16,
        },
      });

      cameraStream.current = media;
      processedMicStream.current = setupProcessedMicStream(media);
      const audioTrack = media.getAudioTracks()[0];
      if (!audioTrack) {
        media.getTracks().forEach((track) => track.stop());
        throw new Error("No microphone audio track was found.");
      }
      audioTrack.enabled = true;
      audioTrack.addEventListener("ended", () => {
        registerIntegrityWarning("Integrity flag: microphone track stopped.");
        addTranscript("System", "Microphone stopped. Re-enable camera and mic before continuing.");
      });
      if (videoRef.current) videoRef.current.srcObject = media;
      setupAudioMeter(media);
      setPermission("granted");
      setState("ready");
      addTranscript(
        "System",
        `Camera and microphone permissions granted. Mic filter ${processedMicStream.current ? "enabled" : "unavailable; using raw mic"}.`
      );
    } catch (err) {
      setPermission("denied");
      setError(err instanceof Error ? err.message : "Camera and microphone permission was denied or unavailable.");
    }
  };

  const requestFullscreen = async () => {
    setError("");
    try {
      await document.documentElement.requestFullscreen();
      setFullscreenReady(true);
    } catch {
      setFullscreenReady(false);
      setError("Fullscreen permission is required before starting the interview.");
    }
  };

  const setupAudioMeter = (stream: MediaStream) => {
    const audioWindow = window as BrowserWindowWithAudio;
    const AudioContextClass = audioWindow.AudioContext || audioWindow.webkitAudioContext;
    if (!AudioContextClass) return;
    const audioContext = new AudioContextClass();
    const analyser = audioContext.createAnalyser();
    const source = audioContext.createMediaStreamSource(stream);
    const data = new Uint8Array(analyser.frequencyBinCount);
    analyser.fftSize = 512;
    source.connect(analyser);

    const tick = () => {
      analyser.getByteFrequencyData(data);
      const avg = data.reduce((sum, value) => sum + value, 0) / data.length;
      const level = Math.min(100, Math.round(avg * 1.3));
      candidateAudioLevel.current = level;
      if (candidateInputOpen.current && level > 6) {
        lastCandidateSpeechAt.current = performance.now();
      }
      setSignals((current) => ({
        ...current,
        audioLevel: level,
      }));
      requestAnimationFrame(tick);
    };
    tick();
  };

  const setupProcessedMicStream = (stream: MediaStream) => {
    const audioWindow = window as BrowserWindowWithAudio;
    const AudioContextClass = audioWindow.AudioContext || audioWindow.webkitAudioContext;
    if (!AudioContextClass) return null;

    try {
      const audioContext = new AudioContextClass();
      const source = audioContext.createMediaStreamSource(stream);
      const highPass = audioContext.createBiquadFilter();
      const compressor = audioContext.createDynamicsCompressor();
      const analyser = audioContext.createAnalyser();
      const gateGain = audioContext.createGain();
      const destination = audioContext.createMediaStreamDestination();
      const samples = new Float32Array(512);

      highPass.type = "highpass";
      highPass.frequency.value = 100;
      highPass.Q.value = 0.7;

      compressor.threshold.value = -24;
      compressor.knee.value = 24;
      compressor.ratio.value = 3;
      compressor.attack.value = 0.004;
      compressor.release.value = 0.22;

      analyser.fftSize = 1024;
      gateGain.gain.value = 1;

      source.connect(highPass);
      highPass.connect(compressor);
      compressor.connect(analyser);
      compressor.connect(gateGain);
      gateGain.connect(destination);

      const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
      const tick = () => {
        analyser.getFloatTimeDomainData(samples);
        let total = 0;
        for (const sample of samples) total += sample * sample;
        const rms = Math.sqrt(total / samples.length);
        const db = 20 * Math.log10(Math.max(rms, 0.00001));

        const floor = micNoiseFloorDb.current;
        const isNearFloor = db < floor + 8;
        micNoiseFloorDb.current = isNearFloor ? floor * 0.95 + db * 0.05 : floor * 0.998 + db * 0.002;

        const threshold = clamp(micNoiseFloorDb.current + 12, -58, -35);
        const targetGain = db > threshold ? 1 : 0.12;
        const smoothing = targetGain > gateGain.gain.value ? 0.015 : 0.12;
        gateGain.gain.setTargetAtTime(targetGain, audioContext.currentTime, smoothing);

        micGateAnimation.current = requestAnimationFrame(tick);
      };
      tick();

      micProcessingContext.current = audioContext;
      return destination.stream;
    } catch {
      stopMicProcessing();
      return null;
    }
  };

  const startRealtimeInterview = async () => {
    const camera = cameraStream.current;
    if (!canStart || !camera) {
      setError("Complete all required checks before starting the interview.");
      return;
    }

    setState("connecting");
    setError("");
    setIsThinking(true);
    closeRealtimeSession();
    // Fresh attempt: clear any assessments/router counters from a previous
    // connection attempt on this page load (closeRealtimeSession() itself
    // must not clear these — it also runs at teardown in finishInterview(),
    // right before the report request needs assessments.current intact).
    assessments.current = [];
    routerHits.current = 0;
    routerMisses.current = 0;
    metrics.current = [];
    currentTurnMetric.current = null;

    try {
      const micStream = processedMicStream.current ?? camera;
      const audioTracks = micStream.getAudioTracks().filter((track) => track.readyState === "live");
      if (!audioTracks.length) {
        throw new Error("Microphone is not active. Click Enable camera and mic again.");
      }
      realtimeInputTracks.current = audioTracks;

      const pc = new RTCPeerConnection({
        iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
      });
      peerConnection.current = pc;

      pc.ontrack = (event) => {
        const [remoteStream] = event.streams;
        if (!remoteStream) return;
        const agentAudio = new Audio();
        agentAudio.autoplay = true;
        agentAudio.muted = !voiceEnabled;
        agentAudio.srcObject = remoteStream;
        audioRef.current = agentAudio;
        agentAudio.play().catch(() => undefined);
        startRemoteAudioMonitor(remoteStream);
      };

      pc.onconnectionstatechange = () => {
        const connectionState = pc.connectionState;
        if (connectionState === "failed" || connectionState === "disconnected") {
          addTranscript("System", `Realtime connection ${connectionState}.`);
          finishInterview(`Realtime connection ${connectionState}.`);
        }
      };

      audioTracks.forEach((track) => pc.addTrack(track, micStream));

      const dc = pc.createDataChannel("oai-events");
      dataChannel.current = dc;
      dc.onmessage = (event) => handleRealtimeEvent(event.data);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (!offer.sdp) {
        throw new Error("Could not create a local SDP offer.");
      }

      const sdpResponse = await fetch(`${BACKEND_URL}/api/realtime/session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/sdp",
          // Phase 6: proves this is a live, active session rather than a
          // client-supplied string the server just trusted. Falls back to
          // the pre-Phase-6 anonymous id when there is no token (i.e. the
          // backend has no DATABASE_URL configured — see
          // create_realtime_session()'s fallback in backend/app/main.py).
          "X-Interview-Token": interviewToken.current || "",
          "X-Candidate-Id": sessionId || "anonymous-candidate",
        },
        body: offer.sdp,
      });
      if (!sdpResponse.ok) {
        throw new Error(await sdpResponse.text());
      }
      const answerSdp = await sdpResponse.text();
      await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });

      await waitForRealtimeReady(dc);

      setTurnNumber(1);
      setState("live");
      setSecondsRemaining(durationMinutes * 60);
      if (sessionId && interviewToken.current) {
        updateSessionStatus(sessionId, interviewToken.current, "in_progress").catch(() => undefined);
      }
      addTranscript("System", "Live realtime audio interview started.");
      startVisionMonitoring();
      responseRequestedForCurrentTurn.current = true;
      dc.send(JSON.stringify({ type: "response.create" }));
    } catch (err) {
      closeRealtimeSession();
      setState("ready");
      setError(err instanceof Error ? err.message : "Live audio interview could not start.");
      addTranscript("System", "Live audio interview could not start.");
    } finally {
      setIsThinking(false);
    }
  };

  const waitForRealtimeReady = (channel: RTCDataChannel) => {
    if (channel.readyState === "open") return Promise.resolve();

    return new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        cleanup();
        reject(new Error("Realtime audio connection timed out."));
      }, REALTIME_TIMEOUT_MS);

      const onOpen = () => {
        cleanup();
        resolve();
      };

      const onClose = () => {
        cleanup();
        reject(new Error("Realtime audio connection closed before it was ready."));
      };

      const cleanup = () => {
        window.clearTimeout(timer);
        channel.removeEventListener("open", onOpen);
        channel.removeEventListener("close", onClose);
        channel.removeEventListener("error", onClose);
      };

      channel.addEventListener("open", onOpen);
      channel.addEventListener("close", onClose);
      channel.addEventListener("error", onClose);
    });
  };

  const isMeaningfulCandidateTranscript = (text: string) => {
    const normalized = text.toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
    if (!normalized) return false;
    if (/^(yes|yeah|yep|ok|okay|ready|sure|no|nope|i can hear you|can hear you)$/.test(normalized)) {
      return true;
    }
    if (/^(um|umm|uh|hmm|hm|ah|er|noise|silence)$/i.test(normalized)) return false;
    const words = normalized.split(" ").filter(Boolean);
    return words.length >= 2 || normalized.length >= 4;
  };

  const isUnclearTranscript = (text: string) => {
    const normalized = text.toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
    const words = normalized.split(" ").filter(Boolean);
    if (words.length >= 6) return false;
    const common = new Set([
      "i",
      "am",
      "ready",
      "yes",
      "yeah",
      "ok",
      "okay",
      "no",
      "know",
      "dont",
      "don",
      "not",
      "sure",
      "can",
      "hear",
      "you",
      "the",
      "a",
      "an",
      "to",
      "it",
      "that",
      "this",
      "is",
      "my",
      "we",
      "would",
      "need",
    ]);
    const uncommon = words.filter((word) => !common.has(word));
    return words.length >= 4 && uncommon.length >= Math.ceil(words.length * 0.65);
  };

  // isSkipAnswer moved to the LEGACY archive at the bottom of this file. Its
  // only caller was the old requestRealtimeResponse(), which used it to
  // prefix "No problem, let's move on" before the next hardcoded question.
  // The Realtime model's own instructions already cover this case ("if the
  // candidate says they do not know... do not repeat... move to a different
  // topic"), so there is nothing left for the client to detect it for.

  const getSideQuestionAction = (text: string): SideQuestionAction | null => {
    const normalized = text.toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
    const words = normalized.split(" ").filter(Boolean);
    const isShort = words.length <= 12;
    const includesAny = (patterns: string[]) => patterns.some((pattern) => normalized.includes(pattern));

    const asksScreenView =
      normalized.includes("screen") ||
      normalized.includes("desktop") ||
      normalized.includes("on my screen") ||
      normalized.includes("see my screen") ||
      normalized.includes("look at my screen") ||
      normalized.includes("what is open");
    const asksCameraView =
      normalized.includes("what can you see") ||
      normalized.includes("what do you see") ||
      normalized.includes("can you see") ||
      normalized.includes("can you see me") ||
      normalized.includes("see my face") ||
      normalized.includes("look at me") ||
      normalized.includes("my camera") ||
      normalized.includes("camera");
    const hasLiveScreen = screenStream.current?.getVideoTracks().some((track) => track.readyState === "live");
    if (asksScreenView) return { vision: hasLiveScreen ? "screen" : "camera" };
    if (asksCameraView) return { vision: "camera" };

    if (includesAny(["what is my current question", "current question", "which question", "question number"])) {
      // There is no fixed question array to index into anymore — the model
      // sequences its own questions. Fall back to the last thing it actually
      // asked, taken from the live transcript rather than a static list.
      const lastAiLine = [...fullTranscriptRef.current].reverse().find((line) => line.speaker === "AI")?.text;
      return { answer: lastAiLine ? `The current question is: ${lastAiLine}` : "Please continue with your current answer." };
    }

    const knownAnswer = sideQuestionAnswers.find((item) =>
      item.patterns.some((pattern) => normalized.includes(pattern))
    )?.answer;
    if (knownAnswer) return { answer: knownAnswer };

    if (
      includesAny([
        "what are you doing",
        "what re you doing",
        "what you doing",
        "what is going on",
        "what are you trying",
        "why are you asking",
      ])
    ) {
      return {
        answer:
          "I am listening to your response and checking whether you asked a side question or finished your answer.",
      };
    }

    if (
      includesAny([
        "are you there",
        "you there",
        "hello",
        "can you answer",
        "answer me",
        "reply me",
        "respond",
        "why are you not answering",
        "why aren t you answering",
        "why dont you answer",
        "why don t you answer",
      ])
    ) {
      return { answer: "Yes, I am here and listening. Go ahead with your question or continue your answer." };
    }

    if (
      includesAny([
        "can i start",
        "shall i start",
        "should i start",
        "can i begin",
        "should i begin",
        "are you ready",
        "can i continue",
        "should i continue",
      ])
    ) {
      return { answer: "Yes, please continue. I am listening." };
    }

    if (
      includesAny([
        "can i stop",
        "should i stop",
        "end interview",
        "finish interview",
        "can we stop",
        "can i pause",
        "can we pause",
      ])
    ) {
      return { answer: "If you need to stop, use the End button. Otherwise, continue your current answer." };
    }

    const startsLikeQuestion =
      isShort &&
      (/^(can|could|will|would|do|does|did|are|is|should|may)\s+(you|i|we|this|it)\b/.test(normalized) ||
        /^(what|who|when|where|why|how)\s+(are|is|do|does|can|could|will|would)\s+(you|this|it|we)\b/.test(
          normalized
        ));
    if (startsLikeQuestion) {
      return { answer: "I am here and listening. Please ask your question clearly or continue your answer." };
    }

    const processQuestion =
      isShort &&
      (normalized.includes("question") ||
        normalized.includes("interview") ||
        normalized.includes("test") ||
        normalized.includes("time") ||
        normalized.includes("ready") ||
        normalized.includes("start") ||
        normalized.includes("pause") ||
        normalized.includes("stop") ||
        normalized.includes("continue")) &&
      (normalized.includes("can i") ||
        normalized.includes("can we") ||
        normalized.includes("can you") ||
        normalized.includes("do i") ||
        normalized.includes("do we") ||
        normalized.includes("do you") ||
        normalized.includes("are we") ||
        normalized.includes("are you") ||
        normalized.includes("should i") ||
        normalized.includes("what") ||
        normalized.includes("when") ||
        normalized.includes("how"));
    if (processQuestion) {
      return { answer: "You are still on the current interview question. Please continue when ready." };
    }

    return null;
  };

  // Sends a canned router answer as spoken audio without a full contextual
  // model round trip. Two data-channel sends: (1) record the exact text as
  // an assistant conversation item so the model's own history stays accurate
  // (it must not later act as if it never said this), and (2) an
  // out-of-band response.create (conversation: "none") that speaks that
  // exact text verbatim — confirmed against the Realtime docs' "Create
  // responses outside the default conversation" section.
  const injectRouterAnswer = (answer: string) => {
    if (!dataChannel.current || dataChannel.current.readyState !== "open") return;
    dataChannel.current.send(
      JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: answer }],
        },
      })
    );
    dataChannel.current.send(
      JSON.stringify({
        type: "response.create",
        response: {
          conversation: "none",
          output_modalities: ["audio"],
          instructions: `Say exactly, word for word, and nothing else: "${answer}"`,
        },
      })
    );
  };

  // Hybrid fast path: the deterministic router answers a known side question
  // (audibility checks, "please repeat that", process questions) without
  // waiting on the model to think about what to say. Returns true if it
  // handled the turn. Vision intents are NOT handled here anymore — as of
  // Phase 2 the model has its own describe_visual_source tool, so a vision
  // ask now falls through and lets the model decide whether/how to call it.
  const respondToSideQuestion = (candidateText: string, sideAction: SideQuestionAction) => {
    if (
      !sideAction.answer ||
      !candidateInputOpen.current ||
      (realtimeResponseInProgress.current && !isSpeakingAiRef.current) ||
      (responseRequestedForCurrentTurn.current && !isSpeakingAiRef.current)
    ) {
      return false;
    }

    const normalized = candidateText.toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
    const now = performance.now();
    if (normalized === lastHandledSideQuestion.current && now - lastHandledSideQuestionAt.current < 1800) {
      return false;
    }

    lastHandledSideQuestion.current = normalized;
    lastHandledSideQuestionAt.current = now;
    responseRequestedForCurrentTurn.current = true;
    pendingCandidateTranscript.current = "";
    candidateTranscriptParts.current = [];
    if (candidateResponseTimer.current) {
      window.clearTimeout(candidateResponseTimer.current);
      candidateResponseTimer.current = 0;
    }

    addTranscript("Candidate", candidateText);
    lastAcceptedCandidateText.current = candidateText;
    lastAcceptedCandidateAt.current = now;

    routerHits.current += 1;
    injectRouterAnswer(sideAction.answer);
    return true;
  };

  // Sends the model's function_call_output back for a given call_id, then
  // asks the model to continue — per the Realtime docs, the model does not
  // resume on its own after a tool result lands.
  const sendToolOutput = (callId: string, output: object) => {
    if (!dataChannel.current || dataChannel.current.readyState !== "open") return;
    dataChannel.current.send(
      JSON.stringify({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: callId,
          output: JSON.stringify(output),
        },
      })
    );
    dataChannel.current.send(JSON.stringify({ type: "response.create" }));
  };

  const executeTool = async (name: string, args: Record<string, unknown>, callId: string) => {
    const toolStartedAt = performance.now();
    try {
      switch (name) {
        case "describe_visual_source": {
          const source = args.source === "screen" ? "screen" : "camera";
          // Guardrail lives in code, not the prompt: the model can ask for a
          // feed it was never given consent for, so refuse before capturing.
          if (source === "screen") {
            const hasLiveScreen = screenStream.current
              ?.getVideoTracks()
              .some((track) => track.readyState === "live");
            if (!hasLiveScreen) {
              sendToolOutput(callId, { error: "screen_not_shared" });
              return;
            }
          }
          const description = await describeVisualSource(source);
          sendToolOutput(callId, { description });
          return;
        }
        case "record_answer_assessment": {
          const topic = typeof args.topic === "string" ? args.topic : "";
          const coverage = typeof args.coverage === "string" ? args.coverage : "weak";
          const followUpNeeded = Boolean(args.follow_up_needed);
          const note = typeof args.note === "string" ? args.note : "";
          const next = [...assessments.current, { topic, coverage, follow_up_needed: followUpNeeded, note }];
          assessments.current = next;
          setTurnNumber((current) => Math.min(current + 1, maxQuestions));
          sendToolOutput(callId, {
            recorded: true,
            topics_completed: next.length,
            topics_remaining: Math.max(0, maxQuestions - next.length),
          });
          return;
        }
        case "end_interview": {
          sendToolOutput(callId, { acknowledged: true });
          // Delay so the closing line the model is about to speak actually
          // finishes playing before we tear the session down.
          window.setTimeout(() => finishInterview("Interview completed."), 3000);
          return;
        }
        default:
          sendToolOutput(callId, { error: "unknown_tool" });
      }
    } catch (err) {
      sendToolOutput(callId, { error: err instanceof Error ? err.message : "tool_execution_failed" });
    } finally {
      if (currentTurnMetric.current) {
        currentTurnMetric.current.toolName = name;
        currentTurnMetric.current.toolMs = Math.round(performance.now() - toolStartedAt);
      }
    }
  };

  const normalizeTranscript = (text: string) => text.replace(/\s+/g, " ").trim();

  // normalizedWords/isLikelyAiEcho moved to the LEGACY archive at the bottom
  // of this file as of Phase 3 — WebRTC's own echo cancellation (enabled via
  // echoCancellation: true on the mic getUserMedia constraints) supersedes
  // the word-overlap heuristic now that real audio, not browser speech
  // recognition, is doing the listening.

  // getNextDiscoveryQuestion, getCurrentDiscoveryQuestion, respondToSideQuestion,
  // and handleCandidateTranscript moved to the LEGACY archive at the bottom of
  // this file. They existed to serve the browser-speech path: picking the next
  // question from a hardcoded array and speaking canned side-question answers
  // via speechSynthesis. The Realtime model now sequences its own questions
  // (DISCOVERY_INTERVIEW_GUIDE, injected server-side) and can already handle
  // brief side questions per its session instructions. The deterministic
  // router (getSideQuestionAction, sideQuestionAnswers) is intentionally left
  // in place, unwired for now — Phase 2 reconnects it as a fast path that
  // injects a canned answer via conversation.item.create instead of TTS.

  const requestRealtimeResponse = () => {
    if (realtimeResponseInProgress.current || responseRequestedForCurrentTurn.current) {
      return;
    }
    if (!dataChannel.current || dataChannel.current.readyState !== "open") {
      return;
    }

    const latestTranscript = normalizeTranscript(pendingCandidateTranscript.current);
    responseRequestedForCurrentTurn.current = true;
    pendingCandidateTranscript.current = "";
    candidateTranscriptParts.current = [];
    if (candidateResponseTimer.current) {
      window.clearTimeout(candidateResponseTimer.current);
      candidateResponseTimer.current = 0;
    }
    if (latestTranscript) {
      lastAcceptedCandidateText.current = latestTranscript;
      lastAcceptedCandidateAt.current = performance.now();
    }
    setTurnNumber((current) => Math.min(current + 1, maxQuestions));
    dataChannel.current.send(JSON.stringify({ type: "response.create" }));
  };

  const scheduleRealtimeResponseAfterCandidateSettles = (text: string) => {
    if (!candidateInputOpen.current || realtimeResponseInProgress.current || responseRequestedForCurrentTurn.current) {
      return;
    }
    pendingCandidateTranscript.current = text;
    if (candidateResponseTimer.current) window.clearTimeout(candidateResponseTimer.current);
    const checkSettled = () => {
      candidateResponseTimer.current = 0;
      const now = performance.now();
      const turnAge = now - candidateTurnStartedAt.current;
      const speechSilence = now - lastCandidateSpeechAt.current;
      const transcriptIdle = now - lastCandidateTranscriptAt.current;
      const enoughSpeechTime = turnAge >= 1300;
      const micQuiet = candidateAudioLevel.current <= 6 && speechSilence >= 900;
      const transcriptSettled = transcriptIdle >= 500;

      if (
        pendingCandidateTranscript.current &&
        candidateInputOpen.current &&
        !realtimeResponseInProgress.current &&
        !responseRequestedForCurrentTurn.current &&
        enoughSpeechTime &&
        micQuiet &&
        transcriptSettled
      ) {
        requestRealtimeResponse();
        return;
      }
      candidateResponseTimer.current = window.setTimeout(checkSettled, 150);
    };
    candidateResponseTimer.current = window.setTimeout(checkSettled, 150);
  };

  // Duration + energy gate for barge-in: a cough or a brief acknowledging
  // "mm-hmm" should not cut the agent off mid-sentence. Only commit once the
  // candidate has kept talking, above a real speech energy level, for this
  // long after input_audio_buffer.speech_started fires.
  const BARGE_IN_MIN_SPEECH_MS = 300;
  const BARGE_IN_MIN_ENERGY = 8;

  const cancelPendingBargeIn = () => {
    if (bargeInTimer.current) {
      window.clearTimeout(bargeInTimer.current);
      bargeInTimer.current = 0;
    }
  };

  const performBargeIn = () => {
    const itemId = activeAssistantItemId.current;
    if (!itemId || !dataChannel.current || dataChannel.current.readyState !== "open") return;

    const elapsedMs = Math.max(0, Math.round(performance.now() - activeAssistantAudioStartedAt.current));

    // Both halves below are required. conversation.item.truncate tells the
    // server how much of this item's audio the candidate actually heard,
    // which keeps the model's own context honest — without it, the model's
    // history still contains the full sentence it intended to say, and it
    // will later reference or assume the candidate heard words that were
    // never played. Flushing local playback (pause/reset/resume) fixes what
    // the candidate hears right now but does nothing for what the model
    // remembers saying; skipping either half leaves a real bug.
    dataChannel.current.send(
      JSON.stringify({
        type: "conversation.item.truncate",
        item_id: itemId,
        content_index: 0,
        audio_end_ms: elapsedMs,
      })
    );

    const agentAudio = audioRef.current;
    if (agentAudio) {
      agentAudio.pause();
      try {
        agentAudio.currentTime = 0;
      } catch {
        // Not seekable on a live MediaStream source in every browser; the
        // pause()/play() cycle is what actually stops and resumes output.
      }
      agentAudio.play().catch(() => undefined);
    }

    activeAssistantItemId.current = null;
    activeAssistantAudioStartedAt.current = 0;
    openCandidateInput();
  };

  const scheduleBargeInCheck = () => {
    cancelPendingBargeIn();
    bargeInTimer.current = window.setTimeout(() => {
      bargeInTimer.current = 0;
      if (
        isSpeakingAiRef.current &&
        activeAssistantItemId.current &&
        candidateAudioLevel.current > BARGE_IN_MIN_ENERGY
      ) {
        performBargeIn();
      }
    }, BARGE_IN_MIN_SPEECH_MS);
  };

  const handleRealtimeEvent = (raw: string) => {
    try {
      const event = JSON.parse(raw);

      if (event.type === "conversation.item.input_audio_transcription.completed") {
        const candidateText = String(event.transcript || "").trim();
        if (performance.now() < ignoreTranscriptUntil.current) {
          return;
        }
        const sideAction = getSideQuestionAction(candidateText);
        if (
          candidateText &&
          candidateInputOpen.current &&
          !realtimeResponseInProgress.current &&
          isMeaningfulCandidateTranscript(candidateText)
        ) {
          // Hybrid fast path: a known canned answer skips the model round
          // trip entirely. A vision intent or no match falls through and
          // lets the model decide (it now has its own describe_visual_source
          // tool for vision asks).
          if (sideAction?.answer && respondToSideQuestion(candidateText, sideAction)) {
            return;
          }
          routerMisses.current += 1;
          candidateTranscriptParts.current.push(candidateText);
          const combinedCandidateText = normalizeTranscript(candidateTranscriptParts.current.join(" "));
          addTranscript("Candidate", candidateText);
          scheduleRealtimeResponseAfterCandidateSettles(combinedCandidateText);
        }
      }

      if (event.type === "conversation.item.input_audio_transcription.failed") {
        addTranscript("System", "Realtime could not transcribe that answer clearly.");
      }

      if (event.type === "input_audio_buffer.speech_started") {
        if (candidateInputOpen.current && !realtimeResponseInProgress.current) {
          if (candidateResponseTimer.current) {
            window.clearTimeout(candidateResponseTimer.current);
            candidateResponseTimer.current = 0;
          }
          const now = performance.now();
          candidateSpeechStartedAt.current = now;
          lastCandidateSpeechAt.current = now;
        } else if (isSpeakingAiRef.current && activeAssistantItemId.current) {
          // Candidate started talking while the agent is mid-response —
          // potential barge-in, gated by scheduleBargeInCheck().
          scheduleBargeInCheck();
        }
        setError("");
      }

      if (event.type === "input_audio_buffer.speech_stopped") {
        // Speech ended before the barge-in gate elapsed — a cough or a
        // brief acknowledgement, not a real interruption. Don't cut the
        // agent off.
        cancelPendingBargeIn();
        // Phase 4: this is the candidate finishing a real turn (not the
        // agent's own barge-in path), so start timing the agent's response.
        if (candidateInputOpen.current && !realtimeResponseInProgress.current) {
          currentTurnMetric.current = {
            turnIndex: metrics.current.length + 1,
            candidateSpeechEndedAt: performance.now(),
          };
        }
        setError("");
      }

      // Agent speech-state tracking for the Realtime WebRTC path. The actual
      // audio plays over the media track (see ontrack in startRealtimeInterview);
      // these data-channel events just tell us when the agent starts and
      // finishes talking so the UI and turn-taking state stay in sync.
      if (event.type === "response.output_audio.delta") {
        setAiSpeaking(true);
        if (typeof event.item_id === "string" && activeAssistantItemId.current !== event.item_id) {
          activeAssistantItemId.current = event.item_id;
          activeAssistantAudioStartedAt.current = performance.now();
          if (currentTurnMetric.current && currentTurnMetric.current.firstAgentAudioAt === undefined) {
            currentTurnMetric.current.firstAgentAudioAt = performance.now();
          }
        }
      }

      if (event.type === "response.done") {
        ignoreTranscriptUntil.current = performance.now() + 180;
        window.setTimeout(openCandidateInput, 120);
        activeAssistantItemId.current = null;
        activeAssistantAudioStartedAt.current = 0;
        cancelPendingBargeIn();
        if (currentTurnMetric.current) {
          metrics.current = [...metrics.current, currentTurnMetric.current];
          currentTurnMetric.current = null;
        }
      }

      // Function calling: response.output_item.done gives name, call_id, and
      // the fully-accumulated arguments together in one event once a
      // function_call output item finishes — confirmed against the Realtime
      // docs rather than reconstructing from the separate
      // response.function_call_arguments.delta/done stream.
      if (event.type === "response.output_item.done") {
        const item = event.item as RealtimeFunctionCallItem | undefined;
        if (item?.type === "function_call" && item.call_id && item.name) {
          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = item.arguments ? JSON.parse(item.arguments) : {};
          } catch {
            sendToolOutput(item.call_id, { error: "bad_arguments" });
            return;
          }
          void executeTool(item.name, parsedArgs, item.call_id);
        }
      }

      if (event.type === "error") {
        openCandidateInput();
        addTranscript("System", event.error?.message ?? "Realtime event error.");
      }
    } catch {
      addTranscript("System", "Received an unreadable realtime event.");
    }
  };

  // startDemo/nextDemoQuestion moved to the LEGACY archive at the bottom of
  // this file — the demo mode existed only to compensate for the old
  // browser-speech path having no real model in the loop.

  const endInterview = () => {
    finishInterview("Interview ended and media tracks stopped.");
  };

  const permissionReady = permission === "granted";
  const environmentReady = permissionReady && signals.brightness >= 18 && signals.faceSignal >= 12;
  const allChecksReady =
    instructionsAccepted && permissionReady && fullscreenReady && environmentReady && !securityLocked;
  const canStart = allChecksReady && (state === "ready" || state === "setup");
  const interviewStarted = state === "interview" || state === "live" || state === "connecting" || state === "ended";
  const timerText = `${Math.floor(secondsRemaining / 60)
    .toString()
    .padStart(2, "0")}:${(secondsRemaining % 60).toString().padStart(2, "0")}`;

  if (linkChecking) {
    return (
      <main className="shell">
        <section className="invalid-link">
          <Lock size={34} />
          <h1>Verifying interview link...</h1>
        </section>
      </main>
    );
  }

  if (!linkValid) {
    return (
      <main className="shell">
        <section className="invalid-link">
          <Lock size={34} />
          <h1>Interview link required</h1>
          <p>{linkError || "This page opens only from a generated candidate interview link."}</p>
        </section>
      </main>
    );
  }

  if (state === "ended") {
    return (
      <main className="shell">
        <section className="thank-you-screen">
          <CheckCircle2 size={46} />
          <p className="eyebrow">Interview submitted</p>
          <h1>Thank you for attending the interview</h1>
          <p>
            Your responses have been submitted. The assessment report will be reviewed
            by the hiring team.
          </p>
          {isThinking && <span>Finalizing interview report...</span>}
        </section>
      </main>
    );
  }

  return (
    <main className="shell">
      <section className="topbar">
        <div>
          <p className="eyebrow">Proctored interview session</p>
          <h1>Discovery Intake Interview</h1>
        </div>
        <div className={`status status-${state}`}>
          <Radio size={18} />
          <span>{state} · {timerText}</span>
        </div>
      </section>

      <section className="candidate-layout">
        <div className="interview-main">
          <div className="video-wrap">
            <video ref={videoRef} className="candidate-video" autoPlay muted playsInline />
            {!permissionReady && (
              <div className="video-placeholder">
                <Camera size={40} />
                <span>Camera preview appears after consent</span>
              </div>
            )}
            <div className="video-badge">
              <Activity size={16} />
              <span>{signals.attention}</span>
            </div>
          </div>

          <section className="question-panel">
            <div className="question-header">
              <p className="eyebrow">{interviewStarted ? `Interview turn ${turnNumber}` : "Before you begin"}</p>
              <button
                className="icon-button"
                onClick={() => {
                  const next = !voiceEnabled;
                  setVoiceEnabled(next);
                  if (audioRef.current) audioRef.current.muted = !next;
                }}
                title={voiceEnabled ? "Turn AI voice off" : "Turn AI voice on"}
              >
                {voiceEnabled ? <Volume2 size={18} /> : <VolumeX size={18} />}
              </button>
            </div>
            <h2>
              {currentQuestion ||
                (state === "live"
                  ? "Realtime audio interview is active. Listen and answer out loud."
                  : "Read the instructions, complete checks, then start the interview.")}
            </h2>
            <div className="answer-box">
              <p className="thinking">
                {state === "live"
                  ? "Speak naturally. The interviewer will listen and respond in realtime audio."
                  : "Start the realtime interview when all checks are ready."}
              </p>
              {isThinking && <p className="thinking">AI interviewer is preparing the next question...</p>}
              {isSpeakingAi && <p className="thinking">AI interviewer is speaking...</p>}
            </div>
          </section>
        </div>

        <aside className="candidate-panel">
          <div className="locked-profile">
            <div>
              <span>Candidate</span>
              <strong>{candidateName}</strong>
            </div>
            <p>
              <Lock size={15} />
              Assigned by exam link
            </p>
          </div>

          {!instructionsAccepted && (
            <div className="instructions-card">
              <ClipboardCheck size={22} />
              <div>
                <strong>Candidate instructions</strong>
                <p>Stay on this tab, keep fullscreen active, and answer without outside help. Pasting answers is blocked and integrity events are logged.</p>
                <label className="consent-check">
                  <input
                    type="checkbox"
                    checked={instructionsAccepted}
                    onChange={(event) => setInstructionsAccepted(event.target.checked)}
                  />
                  I understand and agree
                </label>
              </div>
            </div>
          )}

          <div className="consent">
            <ShieldCheck size={20} />
            <p>
              Camera and microphone are used only for this interview session.
            </p>
          </div>

          <div className="actions">
            <button onClick={requestPermissions} className={permissionReady ? "" : "primary"}>
              <Mic size={18} />
              {permissionReady ? "Camera and mic ready" : "Enable camera and mic"}
            </button>
            <button onClick={requestFullscreen}>
              <Maximize2 size={18} />
              {fullscreenReady ? "Fullscreen ready" : "Enter fullscreen"}
            </button>
            <button onClick={startInterview} disabled={!canStart || isThinking}>
              <Play size={18} />
              Start realtime interview
            </button>
            <button onClick={endInterview} className="danger">
              <CircleStop size={18} />
              End
            </button>
          </div>

          {!allChecksReady && (
            <div className="start-gate">
              <AlertTriangle size={18} />
              <span>Start unlocks after instructions, camera, mic, fullscreen, and visibility checks pass.</span>
            </div>
          )}

          {error && <div className="error">{error}</div>}

          {integrityWarnings.length > 0 && (
            <div className="integrity-box">
              <strong>Integrity flags</strong>
              {integrityWarnings.map((warning, index) => (
                <span key={`${warning}-${index}`}>{warning}</span>
              ))}
            </div>
          )}

          <div className="checklist compact">
            <StatusItem icon={<Camera size={18} />} label="Camera and microphone" ok={permissionReady} />
            <StatusItem icon={<Maximize2 size={18} />} label="Fullscreen required" ok={fullscreenReady} />
            <StatusItem icon={<CheckCircle2 size={18} />} label="Face and lighting visible" ok={environmentReady} />
          </div>

          <div className="signals compact-signals">
            <Signal label="Voice" value={signals.audioLevel} />
            <Signal label="Lighting" value={signals.brightness} />
            <Signal label="Movement" value={signals.movement} />
          </div>

          {report && (
            <div className="report-box">
              <strong>Interview report</strong>
              <p>{report.summary}</p>
              <div className="score-row">
                <span>Communication: {report.communication_rating}/10</span>
                <span>Technical depth: {report.technical_depth}/10</span>
                <span>Integrity: {report.integrity_risk}</span>
              </div>
            </div>
          )}
        </aside>
      </section>

      <section className="history-row">
        <div className="transcript">
          <h2>Interview history</h2>
          <div className="transcript-lines">
            {transcript.map((line, index) => (
              <p key={`${line.speaker}-${index}`} className={`line line-${line.speaker.toLowerCase()}`}>
                <strong>{line.speaker}</strong>
                <span>{line.text}</span>
              </p>
            ))}
          </div>
        </div>
      </section>
    </main>
  );
}

function Signal({ label, value }: { label: string; value: number }) {
  return (
    <div className="signal">
      <div>
        <span>{label}</span>
        <strong>{value}%</strong>
      </div>
      <progress value={value} max="100" />
    </div>
  );
}

function StatusItem({
  icon,
  label,
  ok,
}: {
  icon: React.ReactNode;
  label: string;
  ok: boolean;
}) {
  return (
    <div className={`status-item ${ok ? "ok" : ""}`}>
      {icon}
      <span>{label}</span>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────
// LEGACY: browser Web Speech fallback path.
// Superseded by the OpenAI Realtime WebRTC path in Phase 1.
// Retained deliberately as a restore point, not abandoned work.
// Do not re-enable without also disabling startRealtimeInterview().
// ─────────────────────────────────────────────────────────────
//
// Everything below was live before the Phase 1 Realtime migration: browser
// SpeechRecognition for candidate STT, speechSynthesis for AI TTS, a
// hardcoded discovery-question array driving the question sequence, and a
// scripted demo mode that stood in for having a real model in the loop.
//
// Restoring this path requires re-adding these refs near the top of
// InterviewRoom() (they were commented out in place, not deleted, because
// React hooks must stay inside the component body — see around
// `const ignoreTranscriptUntil = useRef(0);`):
//
//   const discoveryQuestionIndex = useRef(0);
//   const currentSpeech = useRef<SpeechSynthesisUtterance | null>(null);
//   const browserRecognition = useRef<SpeechRecognition | null>(null);
//   const browserRecognitionActive = useRef(false);
//   const lastSpokenAiText = useRef(""); // also needed by isLikelyAiEcho below (Phase 3 legacy)
//
// ---- module-scope question banks ----
//
// const demoQuestions = [
//   "Hi, thanks for joining. How are you doing today, and can you hear me clearly?",
//   "Great. I will walk through a few realistic project situations and ask how you would handle them. Are you ready to begin?",
//   "Imagine a sales team forwards you a short client brief and asks whether delivery can scope it. Walk me through how you would approach the first conversation.",
//   "A stakeholder gives you a very thin answer like, 'we need a dashboard.' How would you follow up without overwhelming them?",
//   "Imagine you are about to hand a project to delivery, but the user journey is still unclear. How would you handle that risk?",
//   "After a call, leadership asks whether the project is ready. How would you structure your response so it is useful and honest?",
// ];
//
// const discoveryQuestions = [
//   "Imagine a sales team forwards you a short client brief and asks whether the project is ready to scope. Walk me through the first things you would try to understand before involving delivery.",
//   "A stakeholder gives you a very thin answer like, 'we need a dashboard.' How would you follow up?",
//   "Imagine the client wants an AI assistant but has not explained their data sources or success criteria. Where would you take the conversation next?",
//   "You are about to hand a project to delivery, but the user journey is still unclear. How would you explain the risk?",
//   "Suppose the happy path is clear but exceptions are not. How would you explore edge cases and handoffs?",
//   "Imagine you have enough information in some areas but big gaps in others. How would you decide whether to keep asking or move forward?",
//   "After a call, leadership asks whether the project is ready. How would you structure the summary so it is useful and honest?",
//   "Imagine delivery will take over next week. What would you include so they do not have to rediscover the same information?",
// ];
//
// ---- component-scope functions (declare inside InterviewRoom()) ----
//
// const stopBrowserRecognition = () => {
//   browserRecognitionActive.current = false;
//   const recognition = browserRecognition.current;
//   browserRecognition.current = null;
//   recognition?.abort?.();
//   recognition?.stop();
// };
//
// const startBrowserRecognition = () => {
//   if (!candidateInputOpen.current || browserRecognitionActive.current) return;
//   const SpeechRecognitionClass =
//     (window as BrowserWindowWithAudio).SpeechRecognition || (window as BrowserWindowWithAudio).webkitSpeechRecognition;
//   if (!SpeechRecognitionClass) {
//     setError("This browser does not support live speech recognition. Use Chrome or Edge for the interview.");
//     return;
//   }
//
//   const recognition = new SpeechRecognitionClass();
//   browserRecognition.current = recognition;
//   browserRecognitionActive.current = true;
//   recognition.continuous = true;
//   recognition.interimResults = true;
//   recognition.maxAlternatives = 1;
//   recognition.lang = "en-US";
//   recognition.onresult = (event: SpeechRecognitionResultEvent) => {
//     let finalText = "";
//     let interimText = "";
//     for (let index = event.resultIndex ?? 0; index < event.results.length; index += 1) {
//       const result = event.results[index];
//       const transcript = result?.[0]?.transcript ?? "";
//       if (result?.isFinal) finalText += ` ${transcript}`;
//       else interimText += ` ${transcript}`;
//     }
//     const heardText = finalText.trim() || interimText.trim();
//     if (heardText) handleCandidateTranscript(heardText);
//   };
//   recognition.onerror = () => undefined;
//   recognition.onend = () => {
//     browserRecognition.current = null;
//     const shouldRestart = browserRecognitionActive.current && candidateInputOpen.current;
//     if (shouldRestart) window.setTimeout(startBrowserRecognition, 120);
//   };
//   try {
//     recognition.start();
//   } catch {
//     browserRecognitionActive.current = false;
//   }
// };
//
// const finishAiSpeech = () => {
//   ignoreTranscriptUntil.current = performance.now() + 180;
//   window.setTimeout(openCandidateInput, 120);
// };
//
// const selectHumanizedVoice = () => {
//   if (!window.speechSynthesis) return undefined;
//   const voices = window.speechSynthesis.getVoices();
//   const preferredNames = [
//     "Microsoft Aria",
//     "Microsoft Jenny",
//     "Google US English",
//     "Google UK English Female",
//     "Samantha",
//     "Alex",
//   ];
//   return (
//     preferredNames
//       .map((name) => voices.find((voice) => voice.name.includes(name)))
//       .find(Boolean) ||
//     voices.find((voice) => voice.lang.toLowerCase().startsWith("en") && voice.localService) ||
//     voices.find((voice) => voice.lang.toLowerCase().startsWith("en"))
//   );
// };
//
// const speakExactQuestion = (
//   text: string,
//   afterSpeech?: () => void,
//   reopenAfterSpeech = true,
//   countAsInterviewTurn = true
// ) => {
//   const spokenText = text.trim();
//   if (!spokenText) return;
//
//   window.speechSynthesis?.cancel();
//   candidateInputOpen.current = true;
//   responseRequestedForCurrentTurn.current = true;
//   lastSpokenAiText.current = spokenText;
//   setAiSpeaking(true);
//   startBrowserRecognition();
//   addTranscript("AI", spokenText);
//   if (countAsInterviewTurn) setTurnNumber((current) => Math.min(current + 1, maxQuestions));
//
//   const finishSpeech = () => {
//     if (reopenAfterSpeech) {
//       finishAiSpeech();
//     } else {
//       stopBrowserRecognition();
//       candidateInputOpen.current = false;
//       responseRequestedForCurrentTurn.current = true;
//       setAiSpeaking(false);
//     }
//     afterSpeech?.();
//   };
//
//   if (!voiceEnabled || typeof SpeechSynthesisUtterance === "undefined" || !window.speechSynthesis) {
//     finishSpeech();
//     return;
//   }
//
//   const utterance = new SpeechSynthesisUtterance(spokenText);
//   const selectedVoice = selectHumanizedVoice();
//   if (selectedVoice) utterance.voice = selectedVoice;
//   utterance.lang = selectedVoice?.lang || "en-US";
//   utterance.rate = 0.9;
//   utterance.pitch = 0.96;
//   utterance.volume = 0.95;
//   utterance.onend = finishSpeech;
//   utterance.onerror = finishSpeech;
//   currentSpeech.current = utterance;
//   window.speechSynthesis.speak(utterance);
// };
//
// const isSkipAnswer = (text: string) => {
//   const normalized = text.toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
//   return /\b(i don t know|i dont know|don t know|dont know|not sure|no idea|cannot answer|can t answer|cant answer)\b/.test(
//     normalized
//   );
// };
//
// const getNextDiscoveryQuestion = () => {
//   const limit = Math.min(maxQuestions, discoveryQuestions.length);
//   if (discoveryQuestionIndex.current >= limit) return null;
//   const question = discoveryQuestions[discoveryQuestionIndex.current];
//   discoveryQuestionIndex.current += 1;
//   return question;
// };
//
// const getCurrentDiscoveryQuestion = () => {
//   const index = Math.max(0, Math.min(discoveryQuestionIndex.current - 1, discoveryQuestions.length - 1));
//   return discoveryQuestions[index] || discoveryQuestions[0];
// };
//
// const respondToSideQuestion = (candidateText: string, sideAction: SideQuestionAction) => {
//   if (
//     !candidateInputOpen.current ||
//     (realtimeResponseInProgress.current && !isSpeakingAiRef.current) ||
//     (responseRequestedForCurrentTurn.current && !isSpeakingAiRef.current)
//   ) {
//     return;
//   }
//
//   const normalized = candidateText.toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
//   const now = performance.now();
//   if (normalized === lastHandledSideQuestion.current && now - lastHandledSideQuestionAt.current < 1800) return;
//
//   lastHandledSideQuestion.current = normalized;
//   lastHandledSideQuestionAt.current = now;
//   window.speechSynthesis?.cancel();
//   currentSpeech.current = null;
//   responseRequestedForCurrentTurn.current = true;
//   pendingCandidateTranscript.current = "";
//   candidateTranscriptParts.current = [];
//   if (candidateResponseTimer.current) {
//     window.clearTimeout(candidateResponseTimer.current);
//     candidateResponseTimer.current = 0;
//   }
//
//   addTranscript("Candidate", candidateText);
//   lastAcceptedCandidateText.current = candidateText;
//   lastAcceptedCandidateAt.current = now;
//
//   if (sideAction.answer) {
//     speakExactQuestion(sideAction.answer, undefined, true, false);
//     return;
//   }
//
//   if (sideAction.vision) {
//     const visionSource = sideAction.vision;
//     speakExactQuestion(
//       "Let me check that.",
//       async () => {
//         const description = await describeVisualSource(visionSource);
//         speakExactQuestion(description, undefined, true, false);
//       },
//       false,
//       false
//     );
//   }
// };
//
// const handleCandidateTranscript = (text: string) => {
//   const candidateText = normalizeTranscript(text);
//   if (!candidateText || performance.now() < ignoreTranscriptUntil.current) return;
//   const sideAction = getSideQuestionAction(candidateText);
//   if (isSpeakingAiRef.current) {
//     if (!sideAction || isLikelyAiEcho(candidateText)) return;
//     respondToSideQuestion(candidateText, sideAction);
//     return;
//   }
//
//   if (!sideAction && isLikelyAiEcho(candidateText)) return;
//   if (!candidateInputOpen.current || realtimeResponseInProgress.current || !isMeaningfulCandidateTranscript(candidateText)) {
//     return;
//   }
//
//   if (sideAction) {
//     respondToSideQuestion(candidateText, sideAction);
//     return;
//   }
//
//   const normalizedCurrent = candidateText.toLowerCase();
//   const normalizedPrevious = lastAcceptedCandidateText.current.toLowerCase();
//   const isDuplicate =
//     Boolean(normalizedPrevious) &&
//     (normalizedCurrent === normalizedPrevious ||
//       normalizedCurrent.includes(normalizedPrevious) ||
//       normalizedPrevious.includes(normalizedCurrent));
//   if (isDuplicate && performance.now() - lastAcceptedCandidateAt.current < 6000) return;
//
//   pendingCandidateTranscript.current = candidateText;
//   lastCandidateTranscriptAt.current = performance.now();
//   scheduleRealtimeResponseAfterCandidateSettles(candidateText);
// };
//
// const startDemo = () => {
//   setState("demo");
//   demoIndex.current = 0;
//   const first = demoQuestions[0];
//   addTranscript("AI", first);
// };
//
// const nextDemoQuestion = () => {
//   demoIndex.current = Math.min(demoIndex.current + 1, demoQuestions.length - 1);
//   const question = demoQuestions[demoIndex.current];
//   addTranscript("AI", question);
// };
//
// ---- Phase 3 addition: AI-echo heuristic, superseded by WebRTC AEC ----
//
// Why this existed: in the browser-speech path, the same browser
// SpeechRecognition instance that listened for the candidate also picked up
// the AI's own voice coming out of the speakers (there was no acoustic echo
// cancellation between the TTS output and the mic input — both were just
// browser APIs with no awareness of each other). isLikelyAiEcho() compared
// each freshly heard transcript against the text the AI had just spoken
// (lastSpokenAiText) and discarded it as a probable echo if word overlap
// was 72% or higher. WebRTC's own echo cancellation (echoCancellation: true
// on the mic getUserMedia constraints, applied before any of our own audio
// processing) handles this acoustically now that real audio — not browser
// speech recognition listening to speaker output — is doing the listening,
// so the heuristic has nothing left to catch.
//
// const normalizedWords = (text: string) =>
//   text
//     .toLowerCase()
//     .replace(/[^\w\s]/g, " ")
//     .replace(/\s+/g, " ")
//     .trim()
//     .split(" ")
//     .filter(Boolean);
//
// const isLikelyAiEcho = (text: string) => {
//   const heardWords = normalizedWords(text);
//   const spokenWords = normalizedWords(lastSpokenAiText.current);
//   if (heardWords.length < 3 || spokenWords.length < 3) return false;
//   const spokenSet = new Set(spokenWords);
//   const overlap = heardWords.filter((word) => spokenSet.has(word)).length / heardWords.length;
//   return overlap >= 0.72;
// };
// ─────────────────────────────────────────────────────────────
