'use client';

import React, { useEffect, useState } from 'react';
import * as ort from 'onnxruntime-web';
import { Settings, RefreshCw, CheckCircle, Activity, Loader2, AlertTriangle } from 'lucide-react';
import { RecordingSession, SignalStorage, preprocessPPG, extractFeatures, performMathEstimation } from '@/lib/signal-processing';
import { readJsonStorage, writeJsonStorage } from '@/lib/browser-storage';
import { getInferenceSession, getModelPath } from '@/lib/onnx-session';
import { ModelExecutionMeta, runVitalsInference } from '@/lib/model-analysis';

const MODEL_PATH = getModelPath();

interface ModelTabResult {
  math: {
    sbp: number;
    dbp: number;
    glucose: number;
  };
  pred: {
    sbp: number;
    dbp: number;
    glucose: number;
  };
  raw: {
    sbp: number;
    dbp: number;
    glucose: number;
  };
}

export default function ModelTab() {
  const [session, setSession] = useState<ort.InferenceSession | null>(null);
  const [loadingStatus, setLoadingStatus] = useState<'idle' | 'loading' | 'success' | 'error'>('idle');
  const [recordings, setRecordings] = useState<RecordingSession[]>([]);
  const [selectedRecId, setSelectedRecId] = useState<string>('');

  const [age, setAge] = useState(30);
  const [height, setHeight] = useState(170);
  const [weight, setWeight] = useState(70);

  const [refSBP, setRefSBP] = useState(120);
  const [refDBP, setRefDBP] = useState(80);
  const [refGlu, setRefGlu] = useState(100);
  const [offsets, setOffsets] = useState({ sbp: 0, dbp: 0, glu: 0 });

  const [result, setResult] = useState<ModelTabResult | null>(null);
  const [modelMeta, setModelMeta] = useState<ModelExecutionMeta | null>(null);
  const [logs, setLogs] = useState<string[]>([]);

  const log = (message: string) => setLogs((prev) => [message, ...prev].slice(0, 50));
  const formatRuntime = (elapsedMs: number) => elapsedMs < 1000 ? `${elapsedMs.toFixed(0)} ms` : `${(elapsedMs / 1000).toFixed(2)} s`;

  useEffect(() => {
    const init = async () => {
      const recs = await new SignalStorage().getSessions();
      const sortedRecs = recs.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      setRecordings(sortedRecs);

      const savedOffsets = readJsonStorage('calibration_offsets', { sbp: 0, dbp: 0, glu: 0 });
      setOffsets({
        sbp: Number(savedOffsets.sbp) || 0,
        dbp: Number(savedOffsets.dbp) || 0,
        glu: Number(savedOffsets.glu) || 0,
      });

      try {
        setLoadingStatus('loading');
        log(`Auto-loading Model: ${MODEL_PATH}...`);
        const loadedSession = await getInferenceSession();
        setSession(loadedSession);
        setLoadingStatus('success');
        log('System Ready: Model Loaded Successfully');
      } catch (err: any) {
        console.error(err);
        setLoadingStatus('error');
        log(`Model Load Failed: ${err.message}`);
      }
    };

    init();
  }, []);

  const runModel = async () => {
    if (!session) return alert('Model is not loaded.');
    if (!selectedRecId) return alert('Please select a recording first.');

    const rec = recordings.find((recording) => recording.id === selectedRecId);
    if (!rec) return;

    try {
      setModelMeta(null);
      setResult(null);
      log('Starting Analysis...');
      const rawValues = rec.rawSignal.map((sample) => sample.value);
      const processed = preprocessPPG(rawValues);

      let feats: number[];
      try {
        feats = extractFeatures(processed);
        log('Features Extracted');
      } catch (error: any) {
        log(`Feature Error: ${error.message}`);
        return;
      }

      const mathEst = performMathEstimation(feats, age, height, weight);
      const inference = await runVitalsInference(
        feats,
        { age, height, weight },
        offsets,
      );

      const final = {
        math: { sbp: mathEst.sbp, dbp: mathEst.dbp, glucose: mathEst.glucose },
        pred: inference.adjusted,
        raw: inference.raw,
      };

      setResult(final);
      setModelMeta(inference.meta);
      log(`Model executed via ${inference.meta.engine} in ${formatRuntime(inference.meta.elapsedMs)}`);
      log(`Done: Predicted SBP=${final.pred.sbp.toFixed(0)}`);
    } catch (err: any) {
      log(`System Error: ${err.message}`);
    }
  };

  const calibrate = () => {
    if (!result) return;

    const newOffsets = {
      sbp: refSBP - result.raw.sbp,
      dbp: refDBP - result.raw.dbp,
      glu: refGlu - result.raw.glucose,
    };

    setOffsets(newOffsets);
    writeJsonStorage('calibration_offsets', newOffsets);
    setResult({ ...result, pred: { sbp: refSBP, dbp: refDBP, glucose: refGlu } });
    log('Calibrated using reference values.');
  };

  return (
    <div className="p-4 space-y-6 pb-24">
      <div className={`bg-card border p-4 rounded-lg flex items-center justify-between ${loadingStatus === 'error' ? 'border-red-500 bg-red-50 dark:bg-red-950/30' : ''}`}>
        <div className="flex items-center gap-3">
          <div className={`p-2 rounded-full ${loadingStatus === 'loading' ? 'bg-blue-100 dark:bg-blue-900' : loadingStatus === 'success' ? 'bg-green-100 dark:bg-green-900' : 'bg-red-100 dark:bg-red-900'}`}>
            {loadingStatus === 'loading' && <Loader2 className="w-5 h-5 animate-spin text-blue-600" />}
            {loadingStatus === 'success' && <CheckCircle className="w-5 h-5 text-green-600" />}
            {loadingStatus === 'error' && <AlertTriangle className="w-5 h-5 text-red-600" />}
            {loadingStatus === 'idle' && <Activity className="w-5 h-5 text-gray-400" />}
          </div>
          <div>
            <h3 className="font-bold text-sm">Predicted Results</h3>
            <p className="text-xs text-muted-foreground">
              {loadingStatus === 'loading' && 'Loading Model...'}
              {loadingStatus === 'success' && 'Model Ready'}
              {loadingStatus === 'error' && 'Model Not Found'}
              {loadingStatus === 'idle' && 'Initializing...'}
            </p>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-2">
        <div className="space-y-1"><label className="text-xs text-muted-foreground ml-1">Age</label><input type="number" value={age} onChange={(e) => setAge(+e.target.value)} className="w-full border p-2 rounded bg-background text-center" /></div>
        <div className="space-y-1"><label className="text-xs text-muted-foreground ml-1">Height (cm)</label><input type="number" value={height} onChange={(e) => setHeight(+e.target.value)} className="w-full border p-2 rounded bg-background text-center" /></div>
        <div className="space-y-1"><label className="text-xs text-muted-foreground ml-1">Weight (kg)</label><input type="number" value={weight} onChange={(e) => setWeight(+e.target.value)} className="w-full border p-2 rounded bg-background text-center" /></div>
      </div>

      <div className="space-y-1">
        <label className="text-xs text-muted-foreground ml-1">Select Measurement Session</label>
        <select
          value={selectedRecId}
          onChange={(e) => {
            setSelectedRecId(e.target.value);
            const rec = recordings.find((recording) => recording.id === e.target.value);
            if (rec) {
              if (rec.age) setAge(rec.age);
              if (rec.height) setHeight(rec.height);
              if (rec.weight) setWeight(rec.weight);
            }
          }}
          className="w-full border p-3 rounded bg-background"
        >
          <option value="">-- Select a Recording --</option>
          {recordings.map((recording) => (
            <option key={recording.id} value={recording.id}>
              {recording.id} - {recording.patientName} ({new Date(recording.startTime).toLocaleTimeString()})
            </option>
          ))}
        </select>
      </div>

      <button onClick={runModel} disabled={!session || !selectedRecId} className="w-full bg-blue-600 hover:bg-blue-700 text-white p-3 rounded font-bold disabled:opacity-50 disabled:cursor-not-allowed transition-all shadow-lg">
        ANALYZE VITALS
      </button>

      {result && (
        <div className="bg-slate-100 dark:bg-slate-900 border p-4 rounded-lg space-y-4 animate-in fade-in slide-in-from-bottom-2">
          <h3 className="text-center text-xs font-bold uppercase text-muted-foreground tracking-widest bg-muted/50 p-1 rounded">Predicted Results</h3>

          {modelMeta && (
            <div className="grid grid-cols-2 gap-2 text-center text-xs">
              <div className="rounded border bg-background/70 px-3 py-2">
                <div className="text-muted-foreground uppercase">Model Runtime</div>
                <div className="font-semibold text-foreground">{formatRuntime(modelMeta.elapsedMs)}</div>
              </div>
              <div className="rounded border bg-background/70 px-3 py-2">
                <div className="text-muted-foreground uppercase">Model Input</div>
                <div className="font-semibold text-foreground">{modelMeta.inputLength} values</div>
              </div>
            </div>
          )}

          <div className="grid grid-cols-3 gap-2 text-center">
            <div className="bg-background p-2 rounded shadow-sm border space-y-2">
              <div className="text-[10px] font-bold text-muted-foreground uppercase">Glucose</div>
              <div className="flex flex-col items-center justify-center bg-muted/30 py-3 rounded">
                <span className="text-2xl font-bold text-orange-600">{result.pred.glucose.toFixed(1)}</span>
              </div>
            </div>
            <div className="bg-background p-2 rounded shadow-sm border space-y-2">
              <div className="text-[10px] font-bold text-muted-foreground uppercase">SBP</div>
              <div className="flex flex-col items-center justify-center bg-muted/30 py-3 rounded">
                <span className="text-2xl font-bold text-blue-600">{result.pred.sbp.toFixed(0)}</span>
              </div>
            </div>
            <div className="bg-background p-2 rounded shadow-sm border space-y-2">
              <div className="text-[10px] font-bold text-muted-foreground uppercase">DBP</div>
              <div className="flex flex-col items-center justify-center bg-muted/30 py-3 rounded">
                <span className="text-2xl font-bold text-green-600">{result.pred.dbp.toFixed(0)}</span>
              </div>
            </div>
          </div>

          <div className="border-t pt-4">
            <h4 className="text-sm font-bold flex gap-2 items-center mb-3"><Settings className="w-4 h-4" /> Calibration (Reference)</h4>
            <div className="flex gap-2 items-center">
              <div className="grid grid-cols-3 gap-2 flex-1">
                <input type="number" value={refSBP} onChange={(e) => setRefSBP(+e.target.value)} className="w-full border p-2 rounded text-sm text-center bg-background" placeholder="SBP" />
                <input type="number" value={refDBP} onChange={(e) => setRefDBP(+e.target.value)} className="w-full border p-2 rounded text-sm text-center bg-background" placeholder="DBP" />
                <input type="number" value={refGlu} onChange={(e) => setRefGlu(+e.target.value)} className="w-full border p-2 rounded text-sm text-center bg-background" placeholder="Glu" />
              </div>
              <button onClick={calibrate} className="bg-slate-800 text-white p-2 rounded hover:bg-slate-700"><RefreshCw className="w-5 h-5" /></button>
            </div>
          </div>
        </div>
      )}

      <div className="bg-black/90 text-green-400 p-3 rounded-lg h-32 overflow-auto text-[10px] font-mono border border-slate-700 shadow-inner">
        {logs.length === 0 && <div className="text-slate-500 italic">System logs will appear here...</div>}
        {logs.map((logLine, index) => <div key={index} className="border-b border-white/5 py-0.5">{logLine}</div>)}
      </div>
    </div>
  );
}
