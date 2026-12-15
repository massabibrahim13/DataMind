// S2 worker: WebLLM engine host (WebWorkerMLCEngineHandler), as planned for the product.
import { WebWorkerMLCEngineHandler } from '@mlc-ai/web-llm';

// Spike-only instrumentation: WebLLM logs GPUDeviceLostInfo as "[object GPUDeviceLostInfo]".
// Log reason/message and uncaptured GPU errors as plain strings so the harness records them.
const t0 = performance.now();
if (self.GPUAdapter?.prototype?.requestDevice) {
  const original = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = async function (...args) {
    const device = await original.apply(this, args);
    device.lost.then((info) => {
      console.error(`[dm] device.lost at ${((performance.now() - t0) / 1000).toFixed(1)}s reason=${info.reason} message=${info.message}`);
    });
    device.addEventListener('uncapturederror', (e) => {
      console.error(`[dm] uncapturederror at ${((performance.now() - t0) / 1000).toFixed(1)}s ${e.error?.constructor?.name}: ${e.error?.message}`);
    });
    return device;
  };
}

const handler = new WebWorkerMLCEngineHandler();
self.onmessage = (msg) => handler.onmessage(msg);
