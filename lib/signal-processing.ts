/**
 * lib/signal-processing.ts
 * Tuned for more realistic BP/Glucose estimation
 */

import { readJsonStorage, removeStorage, writeJsonStorage } from '@/lib/browser-storage';

const FS = 30;
const TRIM_SEC = 3; 

export interface FilterConfig {
  lowCutoff: number;     // Hz
  highCutoff: number;    // Hz
  order: number;         // Butterworth order
  samplingRate: number;  // Hz
}

export interface SignalSample {
  timestamp: number;
  value: number;
}

export interface RecordingSession {
  id: string; // Formatted as 000001, 000002...
  startTime: number;
  endTime?: number;
  samplingRate: number;
  rawSignal: SignalSample[];
  createdAt: Date;
  
  // Demographics
  patientId?: string;
  patientName?: string;
  age?: number;
  height?: number; // cm
  weight?: number; // kg
  
  // Analysis
  features?: number[];
  sbp?: number;
  dbp?: number;
  glucose?: number;
  quality?: string;
  modelRuntimeMs?: number;
  modelEngine?: string;
  modelPath?: string;
  modelInputLength?: number;
}

// ============================================================================
// ESTIMATION LOGIC (Mathematical / Heuristic)
// ============================================================================

export function performMathEstimation(
    features: number[], 
    age: number, 
    height: number, 
    weight: number
) {
    // [0:RI, 1:AIx, 2:sys_slope, 3:dia_slope, 4:PW50, 5:PW75, 6:HR, 7:HRV, 8:AUC, ... 17:LF]
    const RI = features[0] || -0.5; // Reflection Index (usually negative for AC signal)
    const AIx = features[1] || 2.0; // Augmentation Index
    const HR = features[6] || 72;   // Heart Rate
    const STIFF = features[13] || 0.1; // Stiffness proxy

    // Calculate BMI
    const h_m = height / 100;
    const bmi = weight / (h_m * h_m || 1);

    // ---------------------------------------------------------
    // TUNED ESTIMATION FORMULAS (Conservative)
    // ---------------------------------------------------------
    
    // Normalize inputs around averages to prevent "stacking" errors
    const norm_age = Math.max(0, age - 30);      // Add pressure only if > 30
    const norm_bmi = Math.max(0, bmi - 25);      // Add pressure only if overweight
    const norm_hr = Math.max(0, HR - 70);        // Add pressure only if HR > 70
    
    // SBP Estimation
    // Base 110. Add small increments for age, bmi, HR.
    // RI (Reflection Index) is typically negative. A "stiffer" vessel might have a different RI profile.
    // We use a smaller coefficient for RI to prevent it from blowing up the result.
    let est_sbp = 110 
                + (0.4 * norm_age) 
                + (0.5 * norm_bmi) 
                + (0.2 * norm_hr) 
                - (5 * RI); // RI is negative, so this adds ~2-5 mmHg

    // DBP Estimation
    // Base 70. 
    let est_dbp = 70 
                + (0.2 * norm_age) 
                + (0.3 * norm_bmi) 
                + (0.15 * norm_hr)
                - (2 * RI);

    // Glucose Estimation
    // Correlate slightly with BMI and vascular stiffness
    let est_glu = 90 
                + (1.0 * norm_bmi) 
                + (0.2 * norm_age) 
                + (20 * STIFF);

    // ---------------------------------------------------------
    // SAFETY CLAMPING
    // ---------------------------------------------------------
    // Prevent unrealistic extremes even if inputs are weird
    est_sbp = Math.min(Math.max(est_sbp, 95), 160);
    est_dbp = Math.min(Math.max(est_dbp, 60), 100);
    est_glu = Math.min(Math.max(est_glu, 70), 200);

    return {
        sbp: Math.round(est_sbp),
        dbp: Math.round(est_dbp),
        glucose: Math.round(est_glu)
    };
}


// ============================================================================
// PART 2: MATH HELPERS
// ============================================================================

const _mean = (arr: number[]) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
const _min = (arr: number[]) => arr.length ? Math.min(...arr) : 0;
const _max = (arr: number[]) => arr.length ? Math.max(...arr) : 0;

function _std(arr: number[]) {
    if (arr.length <= 1) return 0;
    const m = _mean(arr);
    return Math.sqrt(arr.reduce((a, b) => a + Math.pow(b - m, 2), 0) / arr.length);
}

function gradient(data: number[]): number[] {
    const n = data.length;
    if (n < 2) return new Array(n).fill(0);
    const out = new Array(n).fill(0);
    out[0] = data[1] - data[0];
    out[n - 1] = data[n - 1] - data[n - 2];
    for (let i = 1; i < n - 1; i++) {
        out[i] = (data[i + 1] - data[i - 1]) / 2;
    }
    return out;
}

function trapz(y: number[]): number {
    let sum = 0;
    for (let i = 0; i < y.length - 1; i++) {
        sum += 0.5 * (y[i] + y[i+1]);
    }
    return sum;
}

function getWelchLF(signal: number[], fs: number): number {
    const nperseg = Math.min(256, signal.length); 
    if (nperseg < 32) return 0; 

    const step = Math.floor(nperseg / 2);
    const nWindows = Math.floor((signal.length - nperseg) / step) + 1;
    
    if (nWindows < 1) return 0; 

    const psdAccumulator = new Array(Math.floor(nperseg/2) + 1).fill(0);
    const window = new Array(nperseg).fill(0).map((_, i) => 
        0.5 * (1 - Math.cos((2 * Math.PI * i) / (nperseg - 1)))
    );

    for (let w = 0; w < nWindows; w++) {
        const start = w * step;
        const segment = signal.slice(start, start + nperseg);
        const fftSize = nperseg;
        const spectrum = new Array(Math.floor(fftSize/2) + 1).fill(0);
        
        for (let k = 0; k < spectrum.length; k++) {
            let real = 0, imag = 0;
            const angularFreq = -2 * Math.PI * k / fftSize;
            for (let n = 0; n < fftSize; n++) {
                const wVal = segment[n] * window[n];
                const angle = angularFreq * n;
                real += wVal * Math.cos(angle);
                imag += wVal * Math.sin(angle);
            }
            spectrum[k] = (real*real + imag*imag);
        }
        for (let k = 0; k < spectrum.length; k++) psdAccumulator[k] += spectrum[k];
    }

    const winSumSq = window.reduce((a, b) => a + b*b, 0);
    const scale = 1.0 / (fs * winSumSq || 1);
    const avgPSD = psdAccumulator.map(v => (v / nWindows) * scale);
    
    for (let k = 1; k < avgPSD.length - 1; k++) avgPSD[k] *= 2;

    let lfSum = 0;
    const freqRes = fs / nperseg;
    for (let k = 0; k < avgPSD.length; k++) {
        const f = k * freqRes;
        if (f >= 0.01 && f <= 0.15) lfSum += avgPSD[k];
    }
    return lfSum;
}

// ============================================================================
// PART 3: PREPROCESSING & FEATURES
// ============================================================================

export function preprocessPPG(raw: number[]): number[] {
    if (!raw || raw.length === 0) return [];

    if (raw.some(isNaN)) return raw.map(v => isNaN(v) ? 0 : v);

    // Bandpass (Butterworth 4th order, 0.5-5.0Hz, fs=30)
    const b = [0.032623, 0.0, -0.130493, 0.0, 0.195740, 0.0, -0.130493, 0.0, 0.032623];
    const a = [1.0, -4.8465, 10.6666, -14.1672, 12.0620, -6.6582, 2.3387, -0.4746, 0.0433];
    
    let signal = filtfilt(b, a, raw);
    
    const maxVal = _max(signal.map(Math.abs));
    if (isNaN(maxVal) || maxVal > 1e9) {
        console.warn("Filter unstable. Using raw signal.");
        signal = [...raw]; 
    }

    // Gaussian Filter (sigma=2)
    signal = gaussianFilter1d(signal, 2);

    // Trim
    const trimSamples = TRIM_SEC * FS;
    if (signal.length > 2.5 * trimSamples) {
        signal = signal.slice(trimSamples, signal.length - trimSamples);
    } 
    
    return signal;
}

export function extractFeatures(ppg: number[]): number[] {
    if (!ppg || ppg.length < 30) throw new Error(`Signal too short (${ppg?.length || 0} pts).`);
    
    const stdVal = _std(ppg);
    if (stdVal < 1e-4) throw new Error(`Signal flatline.`);

    // Peak Detection
    const peaks = findPeaks(ppg, 10);
    const valleys = findPeaks(ppg.map(x => -x), 10);

    if (peaks.length < 2) throw new Error(`Not enough peaks.`);
    if (valleys.length < 1) throw new Error("No valleys found.");
    
    const peakValues = peaks.map(i => ppg[i]);
    const peak_val = _mean(peakValues);
    const eps = 1e-6; 

    // Safe Access Utils
    const safeP = (idx: number) => ppg[peaks[Math.min(idx, peaks.length-1)]];
    const safeV = (idx: number) => ppg[valleys[Math.min(idx, valleys.length-1)]];
    const safePi = (idx: number) => peaks[Math.min(idx, peaks.length-1)];
    const safeVi = (idx: number) => valleys[Math.min(idx, valleys.length-1)];

    // Features
    const RI = safeV(0) / (peak_val + eps);
    const AIx = (_max(ppg) - _min(ppg)) / (peak_val + eps);
    const sys_num = safeP(0) - safeV(0);
    const sys_den = Math.abs(safePi(0) - safeVi(0)) + eps;
    const sys_slope = sys_num / sys_den;
    const dia_num = safeP(1) - safeV(0);
    const dia_den = Math.abs(safePi(1) - safeVi(0)) + eps;
    const dia_slope = dia_num / dia_den;
    const PW50 = ppg.filter(v => v > 0.5 * peak_val).length / FS;
    const PW75 = ppg.filter(v => v > 0.75 * peak_val).length / FS;
    const HR = peaks.length * (60 / (ppg.length / FS));
    const RR_intervals = [];
    for(let i=1; i<peaks.length; i++) RR_intervals.push((peaks[i] - peaks[i-1])/FS);
    const HRV = RR_intervals.length > 0 ? _std(RR_intervals) : 0;
    const AUC = trapz(ppg);

    // Stiffness (SDPPG)
    const d1 = gradient(ppg);
    const d2 = gradient(d1);
    const meanD2 = _mean(d2);
    const stdD2 = _std(d2);
    const d2_norm = d2.map(x => (x - meanD2) / (stdD2 + eps));
    const sp = findPeaks(d2_norm, 8); 

    let BA=0, CA=0, DA=0, EA=0, STIFF=0;
    if (sp.length >= 5) {
        const [ia, ib, ic, id, ie] = sp.slice(0, 5);
        const a = d2_norm[ia];
        const b = d2_norm[ib];
        STIFF = Math.abs(a - b);
    }

    // Statistical & Spectral
    const mean_ppg = _mean(ppg);
    const std_ppg = _std(ppg);
    const smooth5 = gaussianFilter1d(ppg, 5);
    const trendGrad = gradient(smooth5);
    const baseline_trend = _mean(trendGrad);
    const LF = getWelchLF(ppg, FS);

    return [
        RI, AIx, sys_slope, dia_slope, PW50, PW75,
        HR, HRV, AUC, BA, CA, DA, EA, STIFF,
        mean_ppg, std_ppg, baseline_trend, LF
    ];
}

// ============================================================================
// PART 4: APP UTILITIES
// ============================================================================

export function applyFilterToArray(data: number[]): number[] {
    return preprocessPPG(data);
}

export function calculateSignalStats(data: number[]) {
    if (!data || data.length === 0) return { mean: 0, std: 0, min: 0, max: 0 };
    return { 
        mean: _mean(data), 
        std: _std(data), 
        min: _min(data), 
        max: _max(data) 
    };
}

export function generateMIMICCSV(session: RecordingSession, startTime: number, endTime: number): string {
    const rows = [['Timestamp', 'PPG']];
    const data = session.rawSignal.filter(s => s.timestamp >= startTime && s.timestamp <= endTime);
    data.forEach(s => rows.push([new Date(s.timestamp).toISOString(), s.value.toString()]));
    return rows.map(r => r.join(',')).join('\n');
}

// ============================================================================
// PART 5: STORAGE UTILS
// ============================================================================

export class SignalStorage {
  async saveSession(session: RecordingSession) {
    const sessions = await this.getSessions();
    const nextSessions = [...sessions, session].slice(-50);

    for (let startIndex = 0; startIndex < nextSessions.length; startIndex++) {
      const candidate = nextSessions.slice(startIndex);
      if (writeJsonStorage('ppg_sessions', candidate)) {
        return;
      }
    }

    throw new Error('Unable to persist this recording locally because device storage is full.');
  }

  async getSessions(): Promise<RecordingSession[]> {
    if (typeof window === 'undefined') return [];

    try {
        const parsed = readJsonStorage<any[]>('ppg_sessions', []);
        if (!Array.isArray(parsed)) return [];

        return parsed.map((x:any) => ({
            ...x,
            createdAt: new Date(x.createdAt)
        })).filter((session) => session.id && Array.isArray(session.rawSignal));
    } catch (e) {
        console.error("Failed to parse sessions", e);
        return [];
    }
  }

  async deleteSession(id: string) {
    const sessions = await this.getSessions();
    const filtered = sessions.filter(s => s.id !== id);
    writeJsonStorage('ppg_sessions', filtered);
  }

  async clearAll() {
    removeStorage('ppg_sessions');
  }

  async generateNextId(): Promise<string> {
    const sessions = await this.getSessions();
    
    // FIX: Filter out large timestamp IDs (e.g. > 1,000,000)
    // We only want to increment the small clean IDs (000001, 000002...)
    const ids = sessions
        .map(s => parseInt(s.id, 10))
        .filter(n => !isNaN(n) && n < 1000000); 

    if (ids.length === 0) return "000001"; 
    
    const maxId = Math.max(...ids);
    const next = maxId + 1;
    return next.toString().padStart(6, '0');
  }
}

// ============================================================================
// PART 6: LOW LEVEL MATH UTILS
// ============================================================================

function filtfilt(b: number[], a: number[], x: number[]): number[] {
    const forward = lfilter(b, a, x);
    const backward = lfilter(b, a, forward.reverse());
    return backward.reverse();
}

function lfilter(b: number[], a: number[], x: number[]): number[] {
    const y = new Array(x.length).fill(0);
    const safe = (v: number) => isNaN(v) ? 0 : v;

    for (let n = 0; n < x.length; n++) {
        for (let i = 0; i < b.length; i++) {
            if (n - i >= 0) y[n] += b[i] * safe(x[n - i]);
        }
        for (let j = 1; j < a.length; j++) {
            if (n - j >= 0) y[n] -= a[j] * safe(y[n - j]);
        }
        y[n] /= a[0];
        if(Math.abs(y[n]) > 1e9) y[n] = 0;
    }
    return y;
}

function gaussianFilter1d(data: number[], sigma: number): number[] {
    const radius = Math.ceil(4 * sigma);
    const kernel: number[] = [];
    let sum = 0;
    for (let i = -radius; i <= radius; i++) {
        const val = Math.exp(-(i * i) / (2 * sigma * sigma));
        kernel.push(val);
        sum += val;
    }
    const normKernel = kernel.map(k => k / sum);
    
    const result = new Array(data.length).fill(0);
    for (let i = 0; i < data.length; i++) {
        let val = 0;
        for (let j = 0; j < normKernel.length; j++) {
            const idx = Math.min(Math.max(i + (j - radius), 0), data.length - 1);
            val += data[idx] * normKernel[j];
        }
        result[i] = val;
    }
    return result;
}

function findPeaks(data: number[], distance: number): number[] {
    const candidates: number[] = [];
    for(let i=1; i<data.length-1; i++){
        if(data[i] > data[i-1] && data[i] > data[i+1]){
            candidates.push(i);
        }
    }
    candidates.sort((a,b) => data[b] - data[a]); 
    
    const kept: number[] = [];
    for(const c of candidates){
        if(!kept.some(k => Math.abs(k - c) < distance)){
            kept.push(c);
        }
    }
    return kept.sort((a,b) => a - b);
}
