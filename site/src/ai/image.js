/** canvas → JPEG，自动降质量/尺寸直到不超过 maxBytes。返回 {mime,b64,bytes,w,h} */
export async function encodeJpeg(canvas, { maxEdge = 1280, maxBytes = 900_000, quality = 0.8 } = {}) {
  let k = Math.min(1, maxEdge / Math.max(canvas.width, canvas.height)), q = quality;
  for (let i = 0; ; i++) {
    let c = canvas;
    if (k < 1) { c = document.createElement('canvas'); c.width = Math.max(1, Math.round(canvas.width * k)); c.height = Math.max(1, Math.round(canvas.height * k)); const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(canvas, 0, 0, c.width, c.height); }
    const url = c.toDataURL('image/jpeg', q), b64 = url.slice(url.indexOf(',') + 1), bytes = b64.length * 3 / 4;
    if (bytes <= maxBytes || i >= 8) return { mime: 'image/jpeg', b64, bytes, w: c.width, h: c.height };
    if (q > 0.5) q -= 0.15; else k *= 0.78;
  }
}
