type PreviewType = { kind: 'image' | 'pdf' | 'video' | 'audio' } |
  { kind: 'office'; format: 'docx' | 'xlsx' } | { kind: 'ebook'; format: 'epub' | 'mobi' };

export function previewType(name: string): PreviewType | null {
  if (/\.(apng|avif|bmp|gif|heic|heif|ico|jfif|jpe?g|png|svg|tiff?|webp)$/i.test(name)) return { kind: 'image' };
  const extension = /\.([^.]+)$/.exec(name)?.[1].toLowerCase();
  switch (extension) {
    case 'pdf': return { kind: 'pdf' };
    case 'mp4': case 'mov': case 'webm': case 'mkv': return { kind: 'video' };
    case 'mp3': case 'm4a': case 'wav': case 'flac': case 'ogg': case 'oga': case 'opus': return { kind: 'audio' };
    case 'docx': case 'xlsx': return { kind: 'office', format: extension };
    case 'epub': case 'mobi': return { kind: 'ebook', format: extension };
    default: return null;
  }
}
