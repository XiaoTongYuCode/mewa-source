import { t } from '../lib/i18n';
import { useLocale } from '../lib/use-locale';
import { useId } from "react";
import { AVATAR_COLORS, AVATAR_SHAPES, type AvatarAppearance, type AvatarColor, type AvatarShape } from "../avatar-types";
import { SHAPE_BY_ID, COLOR_BY_ID } from "../lib/bloub/skins";
import { closedPath, toPoints } from "../lib/bloub/shape";
import { BloubAvatar } from "./BloubAvatar";
import "./avatar-appearance.css";

export const AVATAR_SHAPE_LABELS: Record<AvatarShape, string> = {
  cercle: "圆形", galet: "卵石", squircle: "圆角方形", capsule: "胶囊",
  triangle: "三角形", hexagone: "六边形", nuage: "云朵", goutte: "水滴",
};
export const AVATAR_COLOR_LABELS: Record<AvatarColor, string> = {
  encre: "墨黑", creme: "奶油白", brun: "棕色", rouge: "红色", orange: "橙色", ambre: "琥珀色",
  vert: "绿色", turquoise: "青绿色", bleu: "蓝色", violet: "紫色", rose: "粉色", gris: "灰色",
};

// Static silhouettes share the exact geometry used by the live avatar. Only the
// main preview animates; the choice grid does not create eight animation loops.
const SHAPE_PATHS = new Map(AVATAR_SHAPES.map(shape => {
  const radii = SHAPE_BY_ID.get(shape)!.radii;
  return [shape, closedPath(toPoints({ radii, rot: 0, cx: 0, cy: 0, sx: 1, sy: 1 }, 100))];
}));

interface AvatarAppearanceEditorProps {
  value: AvatarAppearance;
  onChange: (appearance: AvatarAppearance) => void;
  disabled?: boolean;
  label?: string;
  showPreview?: boolean;
  showLabel?: boolean;
}

export function AvatarAppearanceEditor({ value, onChange, disabled = false, label = t("伙伴外观"), showPreview = true, showLabel = true }: AvatarAppearanceEditorProps) {
  useLocale();
  const id = useId();
  return <fieldset className={`avatar-appearance-editor${showPreview ? "" : " avatar-appearance-choices-only"}`} disabled={disabled} aria-label={showLabel ? undefined : label}>
    {showLabel && <legend>{label}</legend>}
    {showPreview && <div className="avatar-appearance-preview">
      <BloubAvatar appearance={value} size={120} label={t("伙伴外观预览")} />
    </div>}
    <fieldset className="avatar-appearance-options">
      <legend>{t("形状")}<span>{t(AVATAR_SHAPE_LABELS[value.shape])}</span></legend>
      <div className="avatar-shape-options">
        {AVATAR_SHAPES.map(shape => <label className="avatar-shape-choice" key={shape}>
          <input type="radio" name={`${id}-shape`} value={shape} checked={value.shape === shape} onChange={() => onChange({ ...value, shape })} />
          <span className="avatar-shape-option">
            <svg viewBox="-140 -140 280 280" width="30" height="30" aria-hidden="true"><path d={SHAPE_PATHS.get(shape)} fill="currentColor" /></svg>
            <span>{t(AVATAR_SHAPE_LABELS[shape])}</span>
          </span>
        </label>)}
      </div>
    </fieldset>
    <fieldset className="avatar-appearance-options">
      <legend>{t("颜色")}<span>{t(AVATAR_COLOR_LABELS[value.color])}</span></legend>
      <div className="avatar-color-options">
        {AVATAR_COLORS.map(color => <label className="avatar-color-choice" key={color} title={t(AVATAR_COLOR_LABELS[color])}>
          <input type="radio" name={`${id}-color`} value={color} aria-label={t(AVATAR_COLOR_LABELS[color])} checked={value.color === color} onChange={() => onChange({ ...value, color })} />
          <span className="avatar-color-option"><span style={{ backgroundColor: COLOR_BY_ID.get(color)!.hex }} /></span>
        </label>)}
      </div>
    </fieldset>
  </fieldset>;
}
