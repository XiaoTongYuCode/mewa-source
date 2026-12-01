import { t } from '../lib/i18n';
import { useLocale, tr } from '../lib/use-locale';
import { useState } from "react";
import {
  ArrowUpRight,
  Paperclip,
  PencilSimple,
  Plus,
  UsersThree,
} from "@phosphor-icons/react";
import type { Bootstrap, Conversation, MessageAttachment } from "../types";
import { onlineFirst, principalBio } from "../lib/principal-presentation";
import { Avatar } from "./Avatar";
import { BotTag } from "./BotTag";
import { GroupAvatar } from "./GroupAvatar";
import { AttachmentImage } from "./AttachmentImage";
import "./social.css";

export interface DetailsPanelProps {
  data: Bootstrap;
  conversation: Conversation;
  actorId: string;
  onProfile: (id: string) => void;
  onAddMember: () => void;
  onImage: (url: string, name?: string) => void;
  onRename: () => void;
}

function SharedContent({
  attachments,
  onImage,
}: {
  attachments: { id: string; attachment: MessageAttachment }[];
  onImage: (url: string, name?: string) => void;
}) {
  useLocale();
  if (attachments.length === 0)
    return (
      <div className="details-shared-empty">
        <Paperclip size={28} />
        <p>{t("还没有照片或文件")}</p>
        <span>{t("聊天中的照片和文件会显示在这里。")}</span>
      </div>
    );
  const images = attachments.filter((item) => item.attachment.type === "image");
  const files = attachments.filter((item) => item.attachment.type === "file");
  return (
    <div className="details-shared">
      {images.length > 0 && (
        <>
          <p className="details-section-label">
            {t("照片")}{" "}<span>{images.length}</span>
          </p>
          <div className="details-shared-images">
            {images.map((item) => (
              <AttachmentImage
                key={item.id}
                url={item.attachment.url}
                name={item.attachment.name}
                onOpen={() =>
                  onImage(item.attachment.url, item.attachment.name)
                }
              />
            ))}
          </div>
        </>
      )}
      {files.length > 0 && (
        <>
          <p className="details-section-label details-file-label">
            {t("文件")}{" "}<span>{files.length}</span>
          </p>
          {files.map((item) => (
            <a
              className="details-shared-file"
              key={item.id}
              href={item.attachment.url}
              download={item.attachment.name}
              title={item.attachment.name}
              target="_blank"
              rel="noreferrer"
            >
              <Paperclip size={20} />
              <span>
                {item.attachment.name}
                <small>{item.attachment.size || t("下载文件")}</small>
              </span>
              <ArrowUpRight size={16} />
            </a>
          ))}
        </>
      )}
    </div>
  );
}

export function DetailsPanel({
  data,
  conversation,
  actorId,
  onProfile,
  onAddMember,
  onImage,
  onRename,
}: DetailsPanelProps) {
  useLocale();
  const [tab, setTab] = useState<"members" | "shared">("members");
  const members = conversation.memberIds
    .map((id) => data.principals.find((person) => person.id === id))
    .filter((person) => person !== undefined);
  const other = members.find((person) => person.id !== actorId);
  const attachments = data.messages
    .filter(
      (message) =>
        message.conversationId === conversation.id && message.attachment,
    )
    .map((message) => ({ id: message.id, attachment: message.attachment! }));
  const isGroup = conversation.kind === "group";
  const description = isGroup ? conversation.description : other ? principalBio(other) : undefined;

  return (
    <aside
      className="details-panel"
      aria-label={isGroup ? t("群聊详情") : t("聊天详情")}
    >
      <header className="details-heading">
        <h2>{t("聊天详情")}</h2>
      </header>
      <div className={`details-summary${isGroup ? " is-group" : ""}`}>
        {isGroup ? (
          <GroupAvatar members={members} label={conversation.name} size={48} conversationId={conversation.id} />
        ) : (
          other && (
            <button
              className={`details-summary-avatar ${other.kind === "agent" ? "is-agent" : ""}`}
              onClick={() => onProfile(other.id)}
              aria-label={t("查看 {0} 的资料", { 0: other.name })}
            >
              <Avatar principal={other} size={72} conversationId={conversation.id} />
            </button>
          )
        )}
        <div className="details-summary-identity">
        <h3>
          {isGroup && conversation.memberIds.includes(actorId) ? (
            <button className="details-group-name" onClick={onRename} aria-label={t("修改群名称")} title={t("修改群名称")}>
              <span>{conversation.name}</span><PencilSimple size={16} aria-hidden="true" />
            </button>
          ) : isGroup ? conversation.name : other?.name || conversation.name}
        </h3>
        {isGroup && (
          <span className="details-summary-status">
            <UsersThree size={15} />
            {members.length} {" "}{t("位成员")}
          </span>
        )}
        {!isGroup && other && (
          <button
            className="details-view-profile"
            onClick={() => onProfile(other.id)}
          >
            {other.kind === "agent" ? t("查看伙伴资料") : t("查看个人资料")}
            <ArrowUpRight size={16} />
          </button>
        )}
        </div>
        {!!description?.trim() && <p>{description}</p>}
      </div>
      <div
        className="details-tabs"
        aria-label={isGroup ? t("群聊信息") : t("聊天信息")}
      >
        <button
          className={tab === "members" ? "active" : ""}
          aria-pressed={tab === "members"}
          onClick={() => setTab("members")}
        >
          {isGroup ? (
            <>
              {t("成员")}<span>{members.length}</span>
            </>
          ) : (
            t("资料")
          )}
        </button>
        <button
          className={tab === "shared" ? "active" : ""}
          aria-pressed={tab === "shared"}
          onClick={() => setTab("shared")}
        >{tr("照片与文件{0}", { 0: attachments.length > 0 && <span>{attachments.length}</span> })}</button>
      </div>
      {tab === "shared" ? (
        <SharedContent attachments={attachments} onImage={onImage} />
      ) : isGroup ? (
        <div className="details-members">
          {onlineFirst(members).map((person) => {
            const bio = principalBio(person);
            return (
              <button
                className="details-member"
                key={person.id}
                onClick={() => onProfile(person.id)}
              >
                <span className="details-member-avatar">
                  <Avatar principal={person} size={40} framing="body" conversationId={conversation.id} />
                  {person.online && <i />}
                </span>
                <span className="details-member-copy">
                  <span className="details-member-name">
                    <span className="details-member-label">{person.name}</span>
                    {person.kind === "agent" && <BotTag />}
                    {person.id === actorId && <small>{t("你")}</small>}
                  </span>
                  {bio && <span className="details-member-bio">{bio}</span>}
                </span>
                <ArrowUpRight className="details-member-arrow" size={16} />
              </button>
            );
          })}
          {conversation.memberIds.includes(actorId) && <button className="details-invite" onClick={onAddMember}>
            <Plus size={18} />
            {t("邀请加入群聊")}</button>}
        </div>
      ) : (
        other && (
          <div className="details-person-about">
            <p className="details-section-label">
              {other.kind === "agent" ? other.soul ? t("个性设定") : t("伙伴简介") : t("个人简介")}
            </p>
            <p>{other.kind === "agent" ? other.soul || principalBio(other) || t("还没有填写简介") : principalBio(other)}</p>
            {other.capabilities && other.capabilities.length > 0 && (
              <>
                <p className="details-section-label details-capability-label">
                  {t("擅长的事情")}</p>
                <div className="details-capability-list">
                  {other.capabilities.map((capability) => (
                    <span key={capability}>{capability}</span>
                  ))}
                </div>
              </>
            )}
          </div>
        )
      )}
    </aside>
  );
}
