// Does Chrome draw SONARA (visualizer, liquid glass) on the NVIDIA card? Laptops often give Chrome the integrated
// graphics. The page reads its WebGL renderer name; when the computer has an NVIDIA card (GET /api/system) and the
// renderer is not it, SONARA says once how to switch Chrome to the NVIDIA card (Windows: Graphics settings).

/** The WebGL renderer string ("ANGLE (NVIDIA, NVIDIA GeForce RTX …)"), or '' when unknown. */
export function webglRenderer(doc = globalThis.document) {
  try {
    const gl = doc.createElement('canvas').getContext('webgl');
    if (!gl) return '';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const name = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return typeof name === 'string' ? name : '';
  } catch {
    return '';
  }
}

/** true when the computer has an NVIDIA card but the browser renders on something else. Pure. */
export function browserOffNvidia(renderer, gpus) {
  const hasNvidia = Array.isArray(gpus) && gpus.some((g) => g?.vendor === 'nvidia');
  if (!hasNvidia || !renderer) return false;
  if (/swiftshader|llvmpipe|microsoft basic/i.test(renderer)) return true;
  return !/nvidia|geforce|rtx|quadro/i.test(renderer);
}
