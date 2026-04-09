import * as ort from 'onnxruntime-web';
import { getInferenceSession, getModelPath } from '@/lib/onnx-session';

export interface ModelOffsets {
  sbp: number;
  dbp: number;
  glu: number;
}

export interface ModelDemographics {
  age: number;
  height: number;
  weight: number;
}

export interface ModelExecutionMeta {
  engine: 'onnxruntime-web/wasm';
  modelPath: string;
  inputName: string;
  outputName: string;
  inputLength: number;
  elapsedMs: number;
}

export interface ModelExecutionResult {
  raw: {
    sbp: number;
    dbp: number;
    glucose: number;
  };
  adjusted: {
    sbp: number;
    dbp: number;
    glucose: number;
  };
  meta: ModelExecutionMeta;
}

function nowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }

  return Date.now();
}

export async function runVitalsInference(
  features: number[],
  demographics: ModelDemographics,
  offsets: ModelOffsets,
): Promise<ModelExecutionResult> {
  const session = await getInferenceSession();
  const inputVector = [
    ...features,
    demographics.age,
    demographics.height,
    demographics.weight,
  ];

  if (inputVector.length !== 21) {
    throw new Error(`Model expected 21 input values, received ${inputVector.length}.`);
  }

  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];
  const tensor = {
    type: 'float32' as const,
    data: Float32Array.from(inputVector),
    dims: [1, inputVector.length] as [number, number],
  };

  const start = nowMs();
  const outputs = await session.run({
    [inputName]: new ort.Tensor(tensor.type, tensor.data, tensor.dims),
  });
  const elapsedMs = nowMs() - start;
  const outputData = outputs[outputName]?.data as Float32Array | undefined;

  if (!outputData || outputData.length < 3) {
    throw new Error('Model output was incomplete.');
  }

  const raw = {
    sbp: Number(outputData[0]),
    dbp: Number(outputData[1]),
    glucose: Number(outputData[2]),
  };

  return {
    raw,
    adjusted: {
      sbp: raw.sbp + offsets.sbp,
      dbp: raw.dbp + offsets.dbp,
      glucose: raw.glucose + offsets.glu,
    },
    meta: {
      engine: 'onnxruntime-web/wasm',
      modelPath: getModelPath(),
      inputName,
      outputName,
      inputLength: inputVector.length,
      elapsedMs,
    },
  };
}
