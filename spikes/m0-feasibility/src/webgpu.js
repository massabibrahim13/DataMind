// S2a: WebGPU availability and adapter capabilities on the actual device.
import { done, fail, record } from './common.js';

const LIMITS = [
  'maxBufferSize',
  'maxStorageBufferBindingSize',
  'maxComputeWorkgroupStorageSize',
  'maxComputeInvocationsPerWorkgroup',
  'maxStorageBuffersPerShaderStage',
  'maxComputeWorkgroupSizeX',
];

async function describe(label, opts) {
  const a = await navigator.gpu.requestAdapter(opts);
  if (!a) {
    record(`adapter.${label}`, { available: false });
    return null;
  }
  const info = a.info ?? (a.requestAdapterInfo ? await a.requestAdapterInfo() : {});
  const limits = Object.fromEntries(LIMITS.map((k) => [k, a.limits[k]]));
  record(`adapter.${label}`, {
    available: true,
    vendor: info.vendor,
    architecture: info.architecture,
    device: info.device,
    description: info.description,
    isFallbackAdapter: info.isFallbackAdapter ?? a.isFallbackAdapter ?? null,
    features: [...a.features].sort(),
    limits,
  });
  return a;
}

async function main() {
  record('navigator', {
    hasGPU: Boolean(navigator.gpu),
    deviceMemoryGB: navigator.deviceMemory ?? null,
    hardwareConcurrency: navigator.hardwareConcurrency,
    secureContext: isSecureContext,
  });
  if (!navigator.gpu) return;
  const hp = await describe('highPerformance', { powerPreference: 'high-performance' });
  await describe('lowPower', { powerPreference: 'low-power' });
  if (hp) {
    const wantF16 = hp.features.has('shader-f16');
    try {
      const dev = await hp.requestDevice({
        requiredFeatures: wantF16 ? ['shader-f16'] : [],
        requiredLimits: { maxBufferSize: hp.limits.maxBufferSize, maxStorageBufferBindingSize: hp.limits.maxStorageBufferBindingSize },
      });
      record('device', { created: true, shaderF16: wantF16, maxBufferSize: dev.limits.maxBufferSize });
      dev.destroy();
    } catch (e) {
      record('device', { created: false, error: String(e) });
    }
  }
}

main().then(done, fail);
