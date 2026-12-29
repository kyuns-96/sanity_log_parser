export interface DownloadBlobOptions {
  mimeType?: string
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  try {
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }
}

export function downloadText(
  content: string | Uint8Array | ArrayBuffer,
  filename: string,
  mimeType = 'text/plain;charset=utf-8',
): void {
  const part: BlobPart =
    content instanceof Uint8Array
      ? (content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength) as ArrayBuffer)
      : content
  downloadBlob(new Blob([part], { type: mimeType }), filename)
}
