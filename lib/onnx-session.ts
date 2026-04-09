import * as ort from 'onnxruntime-web';

const MODEL_PATH = '/Ok_ppg_bp_glucose_final.onnx';
const ORT_WASM_MJS_PATH = '/ort-wasm-simd-threaded.mjs';
const ORT_WASM_BINARY_PATH = '/ort-wasm-simd-threaded.wasm';

let sessionPromise: Promise<ort.InferenceSession> | null = null;

function configureOrt() {
  ort.env.logLevel = 'error';
  ort.env.wasm.proxy = false;
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = {
    mjs: ORT_WASM_MJS_PATH,
    wasm: ORT_WASM_BINARY_PATH,
  };
}

export function getModelPath() {
  return MODEL_PATH;
}

export async function getInferenceSession() {
  if (typeof window === 'undefined') {
    throw new Error('Inference session is only available in the browser.');
  }

  configureOrt();

  if (!sessionPromise) {
    sessionPromise = ort.InferenceSession.create(MODEL_PATH, {
      executionProviders: ['wasm'],
    }).catch((error) => {
      sessionPromise = null;
      throw error;
    });
  }

  return sessionPromise;
}
