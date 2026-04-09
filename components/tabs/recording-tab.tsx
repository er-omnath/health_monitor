'use client';

import { useEffect, useRef, useState } from 'react';
import { RPPGAcquisition } from '@/lib/camera-utils'; 
import { SignalStorage, RecordingSession, preprocessPPG, extractFeatures, performMathEstimation } from '@/lib/signal-processing';
import { readJsonStorage, writeJsonStorage } from '@/lib/browser-storage';
import { ModelExecutionMeta, runVitalsInference } from '@/lib/model-analysis';
import SignalVisualizer from '@/components/visualization/signal-visualizer';
import { Pause, Play, Save, Zap, ZapOff, Timer, User, X, Activity, Loader2, CheckCircle, ShieldAlert, RefreshCcw, Camera } from 'lucide-react';

const SAMPLE_RATE = 30;
const UI_UPDATE_INTERVAL_MS = 200;

export default function RecordingTab() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const recordingIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const torchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [isRecording, setIsRecording] = useState(false);
  const [visRaw, setVisRaw] = useState<number[]>([]);
  const [recordingTime, setRecordingTime] = useState(0);
  const [isTorchOn, setIsTorchOn] = useState(false);
  const [isTorchAvailable, setIsTorchAvailable] = useState(false);
  const [isTorchBusy, setIsTorchBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState("Ready");
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [isCameraStarting, setIsCameraStarting] = useState(false);
  
  const [showUserForm, setShowUserForm] = useState(false);
  const [userDetails, setUserDetails] = useState({ name: '', age: '30', height: '170', weight: '70' });

  const [showResults, setShowResults] = useState(false);
  const [extractedFeatures, setExtractedFeatures] = useState<number[] | null>(null);
  const [pendingSession, setPendingSession] = useState<RecordingSession | null>(null);
  
  // Step 1 Results (Pre-Model - Math Estimated)
  const [initialResults, setInitialResults] = useState<{sbp:number, dbp:number, glucose:number, hr:number, hrv:number} | null>(null);
  
  // Step 2 Results (Post-Model - Predicted Results)
  const [isInferencing, setIsInferencing] = useState(false);
  const [modelResults, setModelResults] = useState<{sbp:number, dbp:number, glucose:number} | null>(null);
  const [modelMeta, setModelMeta] = useState<ModelExecutionMeta | null>(null);
  const [modelRawOutputs, setModelRawOutputs] = useState<{sbp:number, dbp:number, glucose:number} | null>(null);
  const [isSaved, setIsSaved] = useState(false);

  const recordedSamplesRef = useRef<{ timestamp: number; value: number }[]>([]);
  const rpPgRef = useRef<RPPGAcquisition | null>(null);
  const recordingStartRef = useRef<number | null>(null);
  const recordingDurationRef = useRef(0);
  const visualBufferRef = useRef<number[]>([]);
  const lastUiUpdateRef = useRef(0);
  const cameraInitTokenRef = useRef(0);

  const formatRuntime = (elapsedMs: number) => {
    if (elapsedMs < 1000) {
      return `${elapsedMs.toFixed(0)} ms`;
    }

    return `${(elapsedMs / 1000).toFixed(2)} s`;
  };

  const formatRuntimeSeconds = (elapsedMs: number) => {
    const seconds = elapsedMs / 1000;
    if (seconds < 0.01) {
      return `${seconds.toFixed(3)} seconds`;
    }

    return `${seconds.toFixed(2)} seconds`;
  };

  const formattedRecordingTime = recordingTime.toFixed(1).padStart(4, '0');

  useEffect(() => {
    const savedDetails = readJsonStorage('ppg_user_details', null as typeof userDetails | null);
    if (savedDetails) {
      setUserDetails({
        name: savedDetails.name ?? '',
        age: savedDetails.age ?? '30',
        height: savedDetails.height ?? '170',
        weight: savedDetails.weight ?? '70',
      });
    }

    initCamera();
    return () => {
      // In dev (React Strict Mode), effects can mount/unmount twice; bump the token
      // so any in-flight init resolves into a no-op.
      cameraInitTokenRef.current++;
      stopCamera();
    };
  }, []);

  const initCamera = async () => {
    const myToken = ++cameraInitTokenRef.current;
    try {
      setIsCameraStarting(true);
      setCameraError(null);
      setStatusMsg("Starting…");
      rpPgRef.current = new RPPGAcquisition(30);
      const stream = await rpPgRef.current.requestCameraPermission();
      if (cameraInitTokenRef.current !== myToken) {
        // A newer init started (or we unmounted) while awaiting permission.
        stream.getTracks().forEach(t => t.stop());
        return;
      }
      if (videoRef.current) {
        const v = videoRef.current;
        // Reset element state in case a previous init was interrupted.
        v.pause();
        v.srcObject = null;
        v.srcObject = stream;

        // Wait for metadata before playing; avoids sporadic AbortError races.
        await new Promise<void>((resolve) => {
          const onMeta = () => {
            v.removeEventListener('loadedmetadata', onMeta);
            resolve();
          };
          v.addEventListener('loadedmetadata', onMeta, { once: true });
          // If metadata is already there, resolve immediately.
          if (v.readyState >= 1) {
            v.removeEventListener('loadedmetadata', onMeta);
            resolve();
          }
        });

        if (cameraInitTokenRef.current !== myToken) return;

        try {
          await v.play();
        } catch (e: any) {
          // AbortError is common when the UA cancels play during rapid re-inits; ignore it.
          if (e?.name !== 'AbortError') {
            console.error("Play error", e);
          }
        }
        if (torchTimeoutRef.current) clearTimeout(torchTimeoutRef.current);
        torchTimeoutRef.current = setTimeout(() => {
          const torchState = rpPgRef.current?.getTorchState();
          setIsTorchAvailable(Boolean(torchState?.supported));
          setIsTorchOn(Boolean(torchState?.enabled));
        }, 800);
      }
    } catch (e) {
      console.error("Camera init failed", e);
      setStatusMsg("Camera Error");
      const errName = (e as any)?.name as string | undefined;
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        setCameraError("Camera permission was denied. Please allow camera access and try again.");
      } else if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
        setCameraError("No camera was detected on this device.");
      } else {
        setCameraError("The camera could not be started. Please retry.");
      }
    } finally {
      setIsCameraStarting(false);
    }
  };

  const stopCamera = () => {
    if (recordingIntervalRef.current) {
      clearInterval(recordingIntervalRef.current);
      recordingIntervalRef.current = null;
    }
    if (torchTimeoutRef.current) {
      clearTimeout(torchTimeoutRef.current);
      torchTimeoutRef.current = null;
    }
    rpPgRef.current?.stop();
    setIsTorchOn(false);
    setIsTorchAvailable(false);
    setIsTorchBusy(false);
  };

  const handleStartClick = () => {
    if (!videoRef.current || videoRef.current.readyState < 2) return alert("Wait for camera to load...");
    setShowUserForm(true);
  };

  const startRecording = () => {
    if(!userDetails.name || !userDetails.age || !userDetails.height || !userDetails.weight) return alert("Please fill all details");
    writeJsonStorage('ppg_user_details', userDetails);

    setShowUserForm(false);
    if (recordingIntervalRef.current) {
      clearInterval(recordingIntervalRef.current);
    }
    recordedSamplesRef.current = [];
    visualBufferRef.current = [];
    recordingStartRef.current = Date.now();
    recordingDurationRef.current = 0;
    lastUiUpdateRef.current = 0;
    setRecordingTime(0);
    setVisRaw([]);
    setIsRecording(true);
    setStatusMsg("Recording...");
    
    recordingIntervalRef.current = setInterval(() => {
      if (!rpPgRef.current || !videoRef.current) return;
      const val = rpPgRef.current.extractSignal(videoRef.current);
      const now = Date.now();
      recordedSamplesRef.current.push({ timestamp: now, value: val });
      visualBufferRef.current.push(val);
      if (visualBufferRef.current.length > 300) {
        visualBufferRef.current = visualBufferRef.current.slice(-300);
      }

      const startTime = recordingStartRef.current ?? now;
      const durationSeconds = (now - startTime) / 1000;
      recordingDurationRef.current = durationSeconds;

      if (now - lastUiUpdateRef.current >= UI_UPDATE_INTERVAL_MS) {
        lastUiUpdateRef.current = now;
        setVisRaw([...visualBufferRef.current]);
        setRecordingTime(durationSeconds);
      }
    }, 1000 / SAMPLE_RATE); 
  };

  const stopAndAnalyze = async () => {
    setIsRecording(false);
    if(recordingIntervalRef.current) {
      clearInterval(recordingIntervalRef.current);
      recordingIntervalRef.current = null;
    }
    setStatusMsg("Analyzing...");

    const durationSeconds = recordingStartRef.current
      ? (Date.now() - recordingStartRef.current) / 1000
      : recordingDurationRef.current;
    recordingDurationRef.current = durationSeconds;
    setRecordingTime(durationSeconds);
    setVisRaw([...visualBufferRef.current]);

    if (durationSeconds < 10) {
        alert("Recording too short! Need at least 10 seconds.");
        setStatusMsg("Ready");
        return;
    }

    try {
        const raw = recordedSamplesRef.current.map(s => s.value);
        const filtered = preprocessPPG(raw);
        const features = extractFeatures(filtered);
        setExtractedFeatures(features);
        
        const age = parseFloat(userDetails.age) || 30;
        const height = parseFloat(userDetails.height) || 170;
        const weight = parseFloat(userDetails.weight) || 70;

        const mathEst = performMathEstimation(features, age, height, weight);
        setInitialResults({
            sbp: mathEst.sbp,
            dbp: mathEst.dbp,
            glucose: mathEst.glucose,
            hr: Math.round(features[6]),
            hrv: parseFloat(features[7].toFixed(2))
        });

        const storage = new SignalStorage();
        const newId = await storage.generateNextId();
        
        const session: RecordingSession = {
            id: newId,
            createdAt: new Date(),
            startTime: recordedSamplesRef.current[0]?.timestamp || Date.now(),
            endTime: Date.now(),
            samplingRate: 30,
            rawSignal: recordedSamplesRef.current,
            patientName: userDetails.name,
            age: age,
            height: height,
            weight: weight,
            features: features,
            quality: 'Good'
        };

        setPendingSession(session);
        setShowResults(true);
    } catch (e) {
        console.error(e);
        alert("Analysis failed. Try again with a clearer signal.");
        setStatusMsg("Error");
    }
  };

  const handleSaveAndAnalyze = async () => {
    if(!pendingSession || !extractedFeatures) return;
    setIsInferencing(true);
    setModelMeta(null);
    setModelRawOutputs(null);
    
    try {
        const age = parseFloat(userDetails.age) || 30;
        const height = parseFloat(userDetails.height) || 170;
        const weight = parseFloat(userDetails.weight) || 70;
        const offsets = readJsonStorage('calibration_offsets', { sbp: 0, dbp: 0, glu: 0 });
        const inference = await runVitalsInference(
          extractedFeatures,
          { age, height, weight },
          {
            sbp: Number(offsets.sbp) || 0,
            dbp: Number(offsets.dbp) || 0,
            glu: Number(offsets.glu) || 0,
          },
        );

        setModelResults(inference.adjusted);
        setModelRawOutputs(inference.raw);
        setModelMeta(inference.meta);

        const updatedSession = {
            ...pendingSession,
            sbp: inference.adjusted.sbp,
            dbp: inference.adjusted.dbp,
            glucose: inference.adjusted.glucose,
            modelRuntimeMs: inference.meta.elapsedMs,
            modelEngine: inference.meta.engine,
            modelPath: inference.meta.modelPath,
            modelInputLength: inference.meta.inputLength,
        };

        await new SignalStorage().saveSession(updatedSession);
        setIsSaved(true);
    } catch (e) {
        console.error("Inference Error", e);
        alert("Failed to run analysis model.");
    } finally {
        setIsInferencing(false);
    }
  };

  const handleDiscard = () => { if(confirm("Discard this recording?")) resetFlow(); };

  const resetFlow = () => {
    setShowResults(false);
    setExtractedFeatures(null);
    setPendingSession(null);
    setInitialResults(null);
    setModelResults(null);
    setModelRawOutputs(null);
    setModelMeta(null);
    setIsSaved(false);
    setVisRaw([]);
    setRecordingTime(0);
    setStatusMsg("Ready");
    recordedSamplesRef.current = [];
    visualBufferRef.current = [];
    recordingStartRef.current = null;
    recordingDurationRef.current = 0;
    lastUiUpdateRef.current = 0;
  };

  return (
    <div className="space-y-4 p-4 pb-24 relative">
      
      {showUserForm && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
            <div className="bg-card w-full max-w-sm rounded-xl border shadow-2xl p-6 space-y-4 animate-in fade-in zoom-in-95">
                <div className="flex justify-between items-center">
                    <h2 className="text-xl font-bold flex items-center gap-2"><User className="w-5 h-5"/> Patient Details</h2>
                    <button onClick={()=>setShowUserForm(false)}><X className="w-5 h-5"/></button>
                </div>
                <div className="space-y-3">
                    <div>
                        <label className="text-sm font-medium">Name</label>
                        <input type="text" className="w-full bg-background border rounded p-2" value={userDetails.name} onChange={e => setUserDetails({...userDetails, name: e.target.value})} placeholder="Your Name"/>
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                        <div>
                            <label className="text-sm font-medium">Age</label>
                            <input type="number" className="w-full bg-background border rounded p-2" value={userDetails.age} onChange={e => setUserDetails({...userDetails, age: e.target.value})} placeholder="30"/>
                        </div>
                        <div>
                            <label className="text-sm font-medium">Ht (cm)</label>
                            <input type="number" className="w-full bg-background border rounded p-2" value={userDetails.height} onChange={e => setUserDetails({...userDetails, height: e.target.value})} placeholder="175"/>
                        </div>
                        <div>
                            <label className="text-sm font-medium">Wt (kg)</label>
                            <input type="number" className="w-full bg-background border rounded p-2" value={userDetails.weight} onChange={e => setUserDetails({...userDetails, weight: e.target.value})} placeholder="70"/>
                        </div>
                    </div>
                </div>
                <button onClick={startRecording} className="w-full py-3 bg-primary text-primary-foreground rounded-lg font-bold text-lg shadow hover:opacity-90">Confirm & Start</button>
            </div>
        </div>
      )}

      {showResults && initialResults && (
        <div className="fixed inset-0 z-50 bg-black/90 flex items-center justify-center p-4">
            <div className="bg-card w-full max-w-sm rounded-xl border shadow-2xl overflow-hidden animate-in slide-in-from-bottom-10">
                <div className="bg-primary/10 p-4 text-center border-b">
                    <h2 className="text-xl font-bold text-primary flex justify-center items-center gap-2">
                        <Activity className="w-5 h-5" /> Vitals & Analysis
                    </h2>
                    <p className="text-xs text-muted-foreground mt-1">Session: {pendingSession?.id}</p>
                </div>

                <div className="p-6 space-y-6">
                    {/* Top Row: HR & HRV Always Visible (Now Commented Out)
                    <div className="grid grid-cols-2 gap-4 text-center border-b pb-4 border-muted">
                        <div className="space-y-1">
                            <p className="text-xs text-muted-foreground uppercase">Heart Rate</p>
                            <p className="text-3xl font-mono font-bold">{initialResults.hr}</p>
                            <p className="text-[10px] text-muted-foreground">BPM</p>
                        </div>
                        <div className="space-y-1">
                            <p className="text-xs text-muted-foreground uppercase">HRV</p>
                            <p className="text-3xl font-mono font-bold">{initialResults.hrv}</p>
                            <p className="text-[10px] text-muted-foreground">ms (SDNN)</p>
                        </div>
                    </div>
                    */}

                    {!modelResults ? (
                        <div className="grid grid-cols-2 gap-4 text-center">
                            <div className="space-y-1 opacity-70">
                                <p className="text-xs text-muted-foreground uppercase">Est. Systolic</p>
                                <p className="text-2xl font-mono font-bold text-blue-500">{initialResults.sbp}</p>
                                <p className="text-xs text-muted-foreground">mmHg</p>
                            </div>
                            <div className="space-y-1 opacity-70">
                                <p className="text-xs text-muted-foreground uppercase">Est. Diastolic</p>
                                <p className="text-2xl font-mono font-bold text-green-500">{initialResults.dbp}</p>
                                <p className="text-xs text-muted-foreground">mmHg</p>
                            </div>
                        </div>
                    ) : (
                        <div className="animate-in fade-in zoom-in-95 space-y-4">
                            <h3 className="text-center text-xs font-bold uppercase text-muted-foreground tracking-widest bg-muted/50 p-1 rounded">Predicted Results</h3>
                            {modelMeta && (
                                <div className="space-y-2">
                                    <div className="rounded border bg-muted/30 px-3 py-2 text-center text-xs">
                                        <p className="text-muted-foreground uppercase">Time Taken By Model</p>
                                        <p className="font-semibold text-foreground">{formatRuntimeSeconds(modelMeta.elapsedMs)}</p>
                                    </div>
                                    <div className="grid grid-cols-2 gap-2 text-center text-xs">
                                        <div className="rounded border bg-muted/30 px-2 py-2">
                                            <p className="text-muted-foreground uppercase">Model Runtime</p>
                                            <p className="font-semibold text-foreground">{formatRuntime(modelMeta.elapsedMs)}</p>
                                        </div>
                                        <div className="rounded border bg-muted/30 px-2 py-2">
                                            <p className="text-muted-foreground uppercase">Model Input</p>
                                            <p className="font-semibold text-foreground">{modelMeta.inputLength} values</p>
                                        </div>
                                    </div>
                                </div>
                            )}
                            <div className="grid grid-cols-3 gap-2 text-center">
                                <div className="space-y-2">
                                    <p className="text-[10px] text-muted-foreground uppercase font-bold">Glucose</p>
                                    <div className="flex flex-col items-center justify-center bg-muted/30 p-3 rounded">
                                        <p className="text-2xl font-mono font-bold text-orange-600 dark:text-orange-400">{modelResults.glucose.toFixed(1)}</p>
                                    </div>
                                </div>
                                <div className="space-y-2">
                                    <p className="text-[10px] text-muted-foreground uppercase font-bold">Systolic</p>
                                    <div className="flex flex-col items-center justify-center bg-muted/30 p-3 rounded">
                                        <p className="text-2xl font-mono font-bold text-blue-600 dark:text-blue-400">{modelResults.sbp.toFixed(0)}</p>
                                    </div>
                                </div>
                                <div className="space-y-2">
                                    <p className="text-[10px] text-muted-foreground uppercase font-bold">Diastolic</p>
                                    <div className="flex flex-col items-center justify-center bg-muted/30 p-3 rounded">
                                        <p className="text-2xl font-mono font-bold text-green-600 dark:text-green-400">{modelResults.dbp.toFixed(0)}</p>
                                    </div>
                                </div>
                            </div>
                        </div>
                    )}
                </div>

                <div className="grid grid-cols-2 gap-1 p-2 bg-muted/50">
                    {!isSaved ? (
                        <>
                            <button onClick={handleDiscard} disabled={isInferencing} className="py-3 rounded bg-background border shadow-sm hover:bg-destructive/10 hover:text-destructive transition-colors font-medium disabled:opacity-50">Discard</button>
                            <button onClick={handleSaveAndAnalyze} disabled={isInferencing} className="py-3 rounded bg-blue-600 text-white shadow-sm hover:bg-blue-700 transition-colors font-bold flex justify-center items-center gap-2 disabled:opacity-50">
                                {isInferencing ? <Loader2 className="w-5 h-5 animate-spin"/> : <><Save className="w-4 h-4"/> Save & Analyze</>}
                            </button>
                        </>
                    ) : (
                        <button onClick={resetFlow} className="col-span-2 py-3 rounded bg-green-600 text-white shadow-sm hover:bg-green-700 transition-colors font-bold flex justify-center items-center gap-2">
                            <CheckCircle className="w-5 h-5"/> Done
                        </button>
                    )}
                </div>
            </div>
        </div>
      )}

      {/* Video Preview */}
      <div className="relative h-48 bg-black rounded-lg overflow-hidden shadow-md">
        <video ref={videoRef} muted playsInline className="w-full h-full object-cover" />
        {(statusMsg === "Camera Error" || cameraError) && (
          <div className="absolute inset-0">
            <div className="absolute inset-0 bg-gradient-to-br from-slate-950/95 via-slate-950/75 to-slate-900/95" />
            <div className="absolute inset-0 opacity-50 [background-image:radial-gradient(50%_50%_at_50%_50%,rgba(16,185,129,0.25),transparent_65%),radial-gradient(60%_60%_at_20%_20%,rgba(59,130,246,0.18),transparent_60%)]" />
            <div className="relative h-full w-full p-4 flex items-center">
              <div className="w-full">
                <div className="flex items-start gap-3">
                  <div className="mt-0.5 h-10 w-10 rounded-xl bg-white/10 ring-1 ring-white/15 flex items-center justify-center">
                    <ShieldAlert className="h-5 w-5 text-amber-300" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-white font-semibold leading-tight">Camera needs access</p>
                    <p className="text-white/70 text-xs mt-1 leading-relaxed">
                      {cameraError ?? "We couldn’t start the camera. Grant permission and retry."}
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        onClick={initCamera}
                        disabled={isCameraStarting}
                        className="inline-flex items-center gap-2 rounded-lg bg-emerald-500/90 hover:bg-emerald-500 text-slate-950 px-3 py-2 text-xs font-bold shadow-sm disabled:opacity-60"
                      >
                        {isCameraStarting ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCcw className="h-4 w-4" />}
                        Retry Camera
                      </button>
                      <button
                        onClick={() => {
                          // Keep UX simple: just attempt again (this will trigger the platform prompt if available).
                          initCamera();
                        }}
                        disabled={isCameraStarting}
                        className="inline-flex items-center gap-2 rounded-lg bg-white/10 hover:bg-white/15 ring-1 ring-white/15 text-white px-3 py-2 text-xs font-semibold disabled:opacity-60"
                      >
                        <Camera className="h-4 w-4" />
                        Request Permission
                      </button>
                    </div>
                    <div className="mt-3 grid grid-cols-3 gap-2">
                      <div className="rounded-lg bg-white/5 ring-1 ring-white/10 px-2 py-2">
                        <p className="text-[10px] font-bold uppercase tracking-wide text-white/70">Tip</p>
                        <p className="text-[11px] text-white/80 mt-0.5 leading-snug">Use rear camera</p>
                      </div>
                      <div className="rounded-lg bg-white/5 ring-1 ring-white/10 px-2 py-2">
                        <p className="text-[10px] font-bold uppercase tracking-wide text-white/70">Tip</p>
                        <p className="text-[11px] text-white/80 mt-0.5 leading-snug">Enable torch</p>
                      </div>
                      <div className="rounded-lg bg-white/5 ring-1 ring-white/10 px-2 py-2">
                        <p className="text-[10px] font-bold uppercase tracking-wide text-white/70">Tip</p>
                        <p className="text-[11px] text-white/80 mt-0.5 leading-snug">Hold still</p>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
        <div className="absolute top-2 left-2 flex gap-2">
            <button
              onClick={async () => {
                if (!rpPgRef.current || !isTorchAvailable || isTorchBusy) {
                  return;
                }

                setIsTorchBusy(true);
                try {
                  const nextTorchState = !isTorchOn;
                  const enabled = await rpPgRef.current.toggleTorch(nextTorchState);
                  const torchState = rpPgRef.current.getTorchState();
                  setIsTorchAvailable(Boolean(torchState.supported));
                  setIsTorchOn(Boolean(enabled) && nextTorchState && torchState.supported ? Boolean(torchState.enabled || enabled) : Boolean(torchState.enabled));
                } finally {
                  setIsTorchBusy(false);
                }
              }}
              disabled={!isTorchAvailable || isTorchBusy}
              className={`p-2 backdrop-blur rounded-full transition-opacity ${
                isTorchAvailable ? 'bg-black/40' : 'bg-black/20 opacity-50 cursor-not-allowed'
              }`}
            >
            {isTorchOn ? <Zap className="text-yellow-400 w-5 h-5" /> : <ZapOff className="text-white w-5 h-5" />}
            </button>
            <div className="px-3 py-1 bg-black/40 backdrop-blur rounded-full text-white text-xs flex items-center">
              {isCameraStarting ? "Starting…" : statusMsg}
            </div>
        </div>
      </div>

      {/* Timer & Visualizer */}
      <div className="bg-card border rounded-lg p-3">
          <div className="text-center font-mono text-3xl font-bold mb-2 flex justify-center items-center gap-2">
            <Timer className="w-6 h-6 text-muted-foreground"/> 
            <span
              className={`inline-block min-w-[5ch] tabular-nums text-left ${recordingTime < 10 && isRecording ? "text-red-500" : "text-primary"}`}
            >
              {formattedRecordingTime}s
            </span>
          </div>
          {recordingTime < 10 && isRecording && <p className="text-center text-xs text-red-500 animate-pulse">Keep recording... (min 10s)</p>}
          <div className="h-32 bg-slate-950 rounded border border-slate-800 p-1 mt-2">
            <SignalVisualizer rawSignal={visRaw} filteredSignal={[]} color="#10b981" />
          </div>
      </div>

      <div className="flex gap-4 justify-center pt-2">
        {!isRecording ? (
             <button onClick={handleStartClick} className="h-16 w-16 flex items-center justify-center rounded-full shadow-lg bg-green-500 hover:bg-green-600 text-white transition-all hover:scale-105"><Play className="w-8 h-8 ml-1" /></button>
        ) : (
            <button onClick={stopAndAnalyze} className="h-16 w-16 flex items-center justify-center rounded-full shadow-lg bg-red-500 hover:bg-red-600 text-white animate-pulse"><Pause className="w-8 h-8" /></button>
        )}
      </div>
    </div>
  );
}
