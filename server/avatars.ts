import sharp from "sharp";
import { prepareAttachment } from "./attachments.js";
import type { FileStore } from "./file-store.js";
import { HttpError } from "./http-error.js";

export const AVATAR_SIZE = 512;
export const MAX_AVATAR_BYTES = 256 * 1024;

/** One upload policy for onboarding and profile edits, independent of the storage backend. */
export async function saveAvatar(store: FileStore, ownerId: string, image: unknown) {
  if (typeof image !== "string" || !/^data:image\/(png|jpeg|webp|gif);base64,/.test(image))
    throw new HttpError(400, "请选择 JPG、PNG、WebP 或 GIF 图片", "INVALID_AVATAR");
  const { data, metadata } = prepareAttachment({ name: "avatar", type: "image", url: image }, ownerId);
  if (metadata.type !== "image") throw new HttpError(400, "图片无法读取，请重新选择", "INVALID_AVATAR");
  let normalized: Buffer;
  try {
    // Decode real pixels, apply camera orientation, keep only the first animation
    // frame and discard EXIF/GPS/profile metadata when encoding the canonical file.
    const pipeline = sharp(data, { failOn: "warning", limitInputPixels: 32 * 1024 * 1024, pages: 1 })
      .autoOrient()
      .resize(AVATAR_SIZE, AVATAR_SIZE, { fit: "cover", position: "centre" })
      .toColourspace("srgb");
    normalized = await pipeline.clone().webp({ quality: 82, alphaQuality: 90, effort: 4 }).toBuffer();
    for (const quality of [70, 58]) {
      if (normalized.length <= MAX_AVATAR_BYTES) break;
      normalized = await pipeline.clone().webp({ quality, alphaQuality: 80, effort: 4 }).toBuffer();
    }
  } catch {
    throw new HttpError(400, "图片无法读取，请重新选择", "INVALID_AVATAR");
  }
  if (normalized.length > MAX_AVATAR_BYTES)
    throw new HttpError(400, "图片暂时无法处理，请重新选择。", "INVALID_AVATAR");
  return store.save({ name: "avatar.webp", type: "image", url: `data:image/webp;base64,${normalized.toString("base64")}` }, ownerId);
}
