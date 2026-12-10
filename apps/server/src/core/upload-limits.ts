export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_UPLOAD_TEXT_CHARS = 150_000;
export const MAX_UPLOAD_STRUCTURE_CHUNKS = 50;

export function uploadTextTooLongMessage(): string {
  return `文件内容过长(最多 ${MAX_UPLOAD_TEXT_CHARS} 字且不超过 ${MAX_UPLOAD_STRUCTURE_CHUNKS} 个整理块),请分幕或拆成几个小文件后上传`;
}
