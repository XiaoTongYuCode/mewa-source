import type { CSSProperties } from "react";
import { UsersRound } from "lucide-react";
import type { Principal } from "../types";
import { Avatar } from "./Avatar";
import "./group-avatar.css";

export function GroupAvatar({ members, label, size = 36, conversationId }: {
  members: readonly Principal[];
  label: string;
  size?: number;
  conversationId: string;
}) {
  const visible = members.slice(0, 4);
  const scale = visible.length === 1 ? .8 : visible.length === 2 ? .56 : .41;

  return (
    <span className="group-avatar" role="img" aria-label={label}
      data-count={visible.length} style={{ "--group-avatar-size": `${size}px` } as CSSProperties}>
      {visible.length ? visible.map((member) => (
        <span className="group-avatar-member" key={member.id} data-member-id={member.id} aria-hidden="true">
          <Avatar principal={member} size={size * scale} framing="body" conversationId={conversationId} />
        </span>
      )) : <UsersRound className="group-avatar-empty" aria-hidden="true" />}
    </span>
  );
}
