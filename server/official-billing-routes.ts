import { Router } from "express";
import { OFFICIAL_ID } from "../src/official-types.js";
import { attachmentId } from "./attachments.js";
import type { FileStore } from "./file-store.js";
import { HttpError } from "./http-error.js";
import { createOfficialMessagesRouter, type createOfficialMessages } from "./official-messages.js";
import type { Database } from "./seed.js";
import type { StateCommands } from "./state-commands.js";

/** Mounted inside billing's authenticated administrator router, never as a public route. */
export function createOfficialBillingRoutes({ official, db, attachments, avatars, commands }: {
  official: ReturnType<typeof createOfficialMessages>;
  db: Database;
  attachments: FileStore | null;
  avatars?: FileStore | null;
  commands?: StateCommands;
}) {
  const router = Router();
  router.use(createOfficialMessagesRouter(official, commands));
  router.get("/avatars/:id", async (req, res) => {
    const ownerId = String(req.params.id);
    const person = db.principals.find(person => person.id === ownerId && person.kind === 'human');
    const avatar = person?.avatar;
    const id = avatar && attachmentId(avatar.replace(/^\/api\/auth\/avatars\//, '/api/attachments/'));
    const store = avatar?.startsWith('/api/auth/avatars/') ? avatars : attachments;
    const requireCurrentAvatar = () => {
      if (!id || !store || !Object.values(db.auth?.accounts ?? {}).some(account => account.id === ownerId)
        || !db.principals.some(person => person.id === ownerId && person.kind === 'human' && person.avatar === avatar))
        throw new HttpError(404, '没有找到这个头像', 'AVATAR_NOT_FOUND');
    };
    requireCurrentAvatar();
    const file = await store!.read(id!);
    await commands?.refresh();
    requireCurrentAvatar();
    res.set(file.headers).set('Cache-Control', 'private, no-store').send(file.data);
  });
  router.get("/attachments/:id", async (req, res) => {
    const id = String(req.params.id);
    const authorizedStore = () => {
      const chatIds = new Set(db.conversations.filter(chat => chat.kind === "direct" && chat.memberIds.includes(OFFICIAL_ID)).map(chat => chat.id));
      if (!attachments || !db.messages.some(message => !message.deletedAt && chatIds.has(message.conversationId) && message.attachment && attachmentId(message.attachment.url) === id))
        throw new HttpError(404, "没有找到这个附件", "ATTACHMENT_NOT_FOUND");
      return attachments;
    };
    const file = await authorizedStore().read(id);
    // A user may withdraw the message on another API while file I/O is pending.
    await commands?.refresh();
    authorizedStore();
    res.set(file.headers).send(file.data);
  });
  return router;
}
