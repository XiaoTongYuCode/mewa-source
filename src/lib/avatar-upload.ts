import { t } from './i18n';
import { ApiRequestError } from "./client";

/** Lossless local crop keeps uploads small; the server owns the final format and compression. */
export async function prepareAvatar(file: File): Promise<string> {
  if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(file.type))
    throw new ApiRequestError(t("请选择 JPG、PNG、WebP 或 GIF 图片。"), 400);
  if (file.size > 10 * 1024 * 1024)
    throw new ApiRequestError(t("图片太大了，请选择不超过 10 MB 的图片。"), 413);
  let image: ImageBitmap;
  try { image = await createImageBitmap(file); }
  catch { throw new ApiRequestError(t("图片无法读取，请重新选择。"), 400); }
  try {
    const side = Math.min(image.width, image.height);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = Math.min(side, 512);
    const context = canvas.getContext("2d");
    if (!context) throw new ApiRequestError(t("图片暂时无法处理，请重新选择。"), 400);
    context.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  } finally { image.close(); }
}
