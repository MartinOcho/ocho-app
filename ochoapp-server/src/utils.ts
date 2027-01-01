import jwt from "jsonwebtoken";
import { Request, Response } from "express";
import {
  getChatRoomDataInclude,
  getMessageDataInclude,
  getUserDataSelect,
  MessageData,
  RoomData,
  RoomsSection,
} from "./types";
import { handleGetRoomDetails } from "./socket-handlers";
import { DefaultEventsMap, ExtendedError, Server, Socket } from "socket.io";
import chalk from "chalk";
import z from "zod";
import prisma from "./prisma";
import { Prisma, Privilege } from "@prisma/client";


const JWT_SECRET =
  process.env.JWT_SECRET;
const INTERNAL_SECRET = process.env.INTERNAL_SERVER_SECRET;

// Fonction helper pour normaliser les accents
function normalizeText(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/**
 * 🔒 Masque les erreurs serveur internes (Prisma, JS Runtime, Stacktraces)
 * et ne retourne au client que des clés d'erreur sécurisées ou métier.
 */
export function getSafeErrorMessage(error: any, fallbackKey: string = "server_error"): string {
  if (!error) return fallbackKey;

  const msg = typeof error === "string" ? error : error.message;
  if (!msg || typeof msg !== "string") return fallbackKey;

  // Si c'est une exception Prisma, un stack trace ou une erreur runtime JS
  if (
    error.name?.includes("Prisma") ||
    msg.includes("Prisma") ||
    msg.includes("Invalid `prisma.") ||
    msg.includes("invocation:") ||
    msg.includes("\n    at ") ||
    msg.includes("SyntaxError") ||
    msg.includes("TypeError") ||
    msg.length > 120
  ) {
    return fallbackKey;
  }

  return msg;
}

// --- HELPER LOGIQUE INVITATION ---
export async function computeRoomStatus(room: RoomData, userId: string): Promise<"ACTIVE" | "INVITATION_PENDING"> {
  if (room.isGroup) return "ACTIVE";

  const otherMember = room.members.find((m) => m.userId && m.userId !== userId);
  if (!otherMember?.userId) return "ACTIVE";

  // Vérifier si l'autre utilisateur nous suit
  const followsMe = await prisma.follow.findFirst({
    where: { followerId: otherMember.userId, followingId: userId },
  });

  if (followsMe) return "ACTIVE";

  // S'il ne nous suit pas, vérifier s'il y a déjà eu une réponse (message non-invitation)
  const hasReply = await prisma.message.findFirst({
    where: {
      roomId: room.id,
      senderId: otherMember.userId,
      type: { in: ["CONTENT", "VOICENOTE"] },
    },
  });

  if (hasReply) return "ACTIVE";

  // Vérifier s'il y a un message d'invitation en attente
  const hasInvitation = await prisma.message.findFirst({
    where: { roomId: room.id, type: "INVITATION", content: "chat" },
  });

  return hasInvitation ? "INVITATION_PENDING" : "ACTIVE";
}

export async function getUnreadRoomsCount(userId: string): Promise<number> {
  const unreadCount = await prisma.room.count({
    where: {
      members: {
        some: {
          AND: [
            { userId },
            {
              joinedAt: {
                lte: new Date(),
              },
            },
            { OR: [{ leftAt: { lt: new Date() } }, { leftAt: null }] },
          ],
        },
      },
      messages: {
        some: {
          AND: [
            { type: { not: "CREATE" } },
            {
              reads: {
                none: {
                  userId,
                },
              },
            },
            {
              OR: [
                {
                  AND: [
                    { senderId: { not: userId } },
                    {
                      type: {
                        not: "REACTION",
                      },
                    },
                  ],
                },
                {
                  AND: [
                    {
                      type: "REACTION",
                    },
                    {
                      OR: [{ recipientId: userId }, { senderId: userId }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    },
  });
  return unreadCount;
}

export async function getUnreadMessagesCountPerRoom(userId: string, roomId: string): Promise<number> {
  // On s'assure que prisma est bien connecté
  const roomMember = await prisma.roomMember.findUnique({
    where: {
      roomId_userId: {
        userId,
        roomId,
      },
    },
  });

  if (!roomMember) return 0;

  const joinedAt = roomMember.joinedAt;
  const leftAt = roomMember.leftAt;

  const dateFilter: any = { // Typage any temporaire pour flexibilité Prisma ou Prisma.DateTimeFilter
    gte: joinedAt,
  };

  if (leftAt) {
    dateFilter.lte = leftAt;
  }

  const unreadCount = await prisma.message.count({
    where: {
      roomId: roomId,
      createdAt: dateFilter,
      senderId: { not: userId },
      reads: {
        none: {
          userId: userId,
        },
      },
      OR: [
        { type: { not: "REACTION" } },
        {
          AND: [
            { type: "REACTION" },
            { OR: [{ recipientId: userId }, { senderId: userId }] },
          ],
        },
      ],
      NOT: {
        AND: {
          type: "CREATE",
          senderId: userId,
        },
      },
    },
  });

  return unreadCount;
}

export async function validateUserInDb(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true },
  });
  return !!user;
}

export async function validateSession(
  req: Request<{ sessionId: string }>,
  res: Response,
) {
  try {
    const { sessionId } = req.body;
    const internalSecret = req.headers["x-internal-secret"];

    if (internalSecret !== INTERNAL_SECRET || !JWT_SECRET) {
      return res.status(401).json({ error: "Accès refusé" });
    }

    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      include: { user: true },
    });

    if (!session || !session.user) {
      return res.status(401).json({ error: "Session invalide" });
    }

    const token = jwt.sign({ userId: session.user.id }, JWT_SECRET, { expiresIn: "7d" });
    res.json({ token });
  } catch (error) {
    console.error("Validate Session Error:", error);
    res.status(500).json({ error: "Impossible de valider la session" });
  }
}

export async function socketHandler(
  socket: Socket,
  next: (err?: ExtendedError | undefined) => void,
) {
  try {
    const { token } = socket.handshake.auth;
    
    // Ajout d'une vérification de base
    if (!token) return next(new Error("Token manquant"));

    const session = await prisma.session.findUnique({
      where: {
        id: token,
      },
      include: {
        user: {
          select: {
            id: true,
            displayName: true,
            username: true,
            avatarUrl: true,
            isOnline: true,
            lastSeen: true,
          },
        },
      },
    });

    if (!session || !session.user) {
      console.log(chalk.redBright("Impossible de connecter le client"));
      return next(new Error("Session introuvable"));
    }

    socket.data.user = session.user;
    next();
  } catch (error) {
    console.log(chalk.red("Impossible de connecter le client: ", error));
    next(new Error("Erreur de connexion"));
  }
}

export async function getMessageReactions(
  messageId: string,
  currentUserId: string,
) {
  
  const allReactions = await prisma.reaction.findMany({
    where: { messageId },
    select: {
      content: true,
      userId: true,
      createdAt: true, 
      user: {
        select: {
          id: true,
          displayName: true,
          avatarUrl: true,
          username: true,
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });

  const groupedMap = new Map<
    string,
    {
      content: string;
      count: number;
      hasReacted: boolean;
      users: ((typeof allReactions)[0]["user"] & { reactedAt: Date })[];
    }
  >();

  allReactions.forEach((r) => {
    if (!groupedMap.has(r.content)) {
      groupedMap.set(r.content, {
        content: r.content,
        count: 0,
        hasReacted: false,
        users: [],
      });
    }

    const entry = groupedMap.get(r.content)!;
    entry.count++;

    entry.users.push({
      ...r.user,
      reactedAt: r.createdAt,
    });

    if (r.userId === currentUserId) {
      entry.hasReacted = true;
    }
  });

  return Array.from(groupedMap.values());
}

export async function getMessageReads(messageId: string) {
  const message = await prisma.message.findUnique({
    where: { id: messageId },
    select: {
      reads: {
        select: {
          readAt: true,
          user: {
            select: {
              id: true,
              displayName: true,
              username: true,
              avatarUrl: true,
            },
          },
        },
      },
    },
  });

  if (!message) return [];
  return message.reads.map((read) => ({
    ...read.user,
    deliveredAt: null,
    readAt: read.readAt,
  }));
}

export async function getMessageDeliveries(messageId: string) {
  const message = await prisma.message.findUnique({
    where: { id: messageId },
    select: {
      deliveries: {
        select: {
          deliveredAt: true,
          user: {
            select: {
              id: true,
              displayName: true,
              username: true,
              avatarUrl: true,
            },
          },
        },
      },
    },
  });

  if (!message) return [];
  return message.deliveries.map((delivery) => ({
    ...delivery.user,
    deliveredAt: delivery.deliveredAt,
    readAt: null,
  }));
}

export async function getFormattedRooms(
  userId: string,
  username: string,
  cursor?: string | null,
): Promise<RoomsSection> {
  const pageSize = 10;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: getUserDataSelect(userId, username),
  });

  if (!user) throw new Error("user_not_found");

  const lastMessages = await prisma.lastMessage.findMany({
    where: { userId },
    select: {
      roomId: true,
      messageId: true,
      message: { include: getMessageDataInclude(userId) },
      room: { include: getChatRoomDataInclude() },
    },
    orderBy: { createdAt: "desc" },
    take: pageSize + 1,
    cursor: cursor ? { userId_roomId: { userId, roomId: cursor } } : undefined,
  });

  const rooms: Array<
    (RoomData & { status?: "ACTIVE" | "INVITATION_PENDING" }) | null
  > = await Promise.all(
    lastMessages.map(async (lm) => {
      const lastMsg = lm.message as MessageData | null;
      const roomData = lm.room;
      if (!roomData) return null;

      const status = await computeRoomStatus(roomData, userId);
      const unreadCount = await getUnreadMessagesCountPerRoom(userId, roomData.id);

      return {
        ...roomData,
        status,
        unreadCount,
        messages: lastMsg ? [lastMsg] : [],
        members: roomData.members || [],
      };
    }),
  );

  const filteredRooms = rooms.filter(
    (r): r is RoomData & { status?: "ACTIVE" | "INVITATION_PENDING" } => r !== null,
  );

  if (!cursor) {
    // Chercher le dernier message sauvegardé (SAVED texte ou VOICENOTE sans room)
    const savedMessage = await prisma.message.findFirst({
      where: {
        senderId: userId,
        OR: [
          { type: "SAVED" },
          { 
            type: "VOICENOTE",
            roomId: null, // VoiceNote sauvegardée (pas associée à une room)
          },
        ],
      },
      include: getMessageDataInclude(userId),
      orderBy: { createdAt: "desc" },
    });

    if (savedMessage) {
      let type = "CONTENT";
      if (savedMessage.content === "create-" + userId) {
        type = "SAVED";
      } else if (savedMessage.type === "VOICENOTE") {
        type = "VOICENOTE";
      }

      const selfMessage = { ...savedMessage, type };

      const selfRoom: RoomData = {
        id: `saved-${userId}`,
        name: "Messages enregistrés",
        description: null,
        groupAvatarUrl: null,
        privilege: "EDIT_PROFILE",
        isGroup: false,
        createdAt: savedMessage.createdAt,
        maxMembers: 1,
        unreadCount: 0,
        members: [
          {
            user,
            userId: user.id,
            type: "OWNER",
            joinedAt: user.createdAt,
            leftAt: null,
            kickedAt: null,
          },
        ],
        messages: [selfMessage as MessageData],
        createdById: savedMessage.senderId,
      };
      filteredRooms.unshift(selfRoom);
    }
  }

  let nextCursor: string | null = null;
  if (filteredRooms.length > pageSize) {
    const nextItem = filteredRooms.pop();
    nextCursor = nextItem ? nextItem.id : null;
  }

  return { rooms: filteredRooms, nextCursor };
}

export async function searchRooms(
  userId: string,
  username: string,
  query: string,
  roomId?: string | null,
  cursor?: string | null,
): Promise<RoomsSection> {
  const pageSize = 10;
  const normalizedQuery = normalizeText(query);

  // Trouver les messages qui matchent la query
  const messageWhere: Prisma.MessageWhereInput = {
    content: {
      not: "",
    },
    type: { not: "CREATE" },
  };

  if (roomId) {
    messageWhere.roomId = roomId;
  } else {
    // Pour la recherche globale, seulement dans les rooms où l'utilisateur est membre
    messageWhere.room = {
      members: {
        some: {
          userId,
          OR: [{ leftAt: null }, { leftAt: { gt: new Date() } }],
        },
      },
    };
  }

  // Filtrer les messages dont le contenu normalisé contient la query
  const matchingMessages = await prisma.message.findMany({
    where: messageWhere,
    include: {
      ...getMessageDataInclude(userId),
      room: { include: getChatRoomDataInclude() },
    },
    orderBy: { createdAt: "desc" },
    take: pageSize + 1,
    cursor: cursor ? { id: cursor } : undefined,
  });

  // Filtrer côté client pour la recherche (Prisma ne supporte pas bien les regex avec accents)
  const filteredMessages = matchingMessages.filter(msg =>
    msg.content && normalizeText(msg.content).includes(normalizedQuery)
  );

  // Grouper par roomId
  const roomsMap = new Map<string, { room: any; messages: MessageData[] }>();

  for (const msg of filteredMessages) {
    const roomId = msg.roomId;
    if (!roomId) continue;
    if (!roomsMap.has(roomId)) {
      roomsMap.set(roomId, { room: msg.room, messages: [] });
    }
    roomsMap.get(roomId)!.messages.push(msg as MessageData);
  }

  const rooms: RoomData[] = Array.from(roomsMap.values()).map(({ room, messages }) => ({
    ...room,
    messages,
    members: room.members || [],
  }));

  let nextCursor: string | null = null;
  if (filteredMessages.length > pageSize) {
    const nextItem = filteredMessages.pop();
    nextCursor = nextItem ? nextItem.id : null;
    // Retirer aussi de rooms si nécessaire
    if (rooms.length > pageSize) {
      rooms.pop();
    }
  }

  return { rooms, nextCursor };
}

const requiredString = z.string().trim().min(1, "Champ obligatoire");
const requiredThreeChars = requiredString.min(
  3,
  "Ce champ doit contenir au moins trois caractères",
);
export const singleEmojiSchema = z
  .string()
  .trim()
  .regex(
    /^[\p{Emoji}\p{Emoji_Presentation}][\u200D\p{Emoji}\p{Emoji_Presentation}]*$/u,
    "Emoji invalide",
  )
  .refine((str) => [...str].length === 1, {
    message: "Un seul emoji s'il vous plaît",
  });

export const signupSchema = z.object({
  email: requiredString.email("Adresse email invalide"),
  username: requiredThreeChars.regex(
    /^[a-zA-Z0-9_-]+$/,
    "Nom d'utilisateur doit contenir uniquement des lettres, des chiffres, des tirets ou des tirets bas",
  ),
  password: z
    .string()
    .min(8, "Mot de passe doit contenir au moins 8 caractères"),
});

export type SignupValues = z.infer<typeof signupSchema>;

export const loginSchema = z.object({
  username: requiredString,
  password: requiredString,
});

export type LoginValues = z.infer<typeof loginSchema>;

export const sessionSchema = z.object({
  id: requiredString,
  userId: requiredString,
});

export type SessionValues = z.infer<typeof sessionSchema>;

export const MessageSchema = z.object({
  content: z.string(),
  roomId: z.string(),
  senderId: z.string(),
});

export const addMemberSchema = z.object({
  roomId: z.string(),
  members: z.array(z.string()),
});
export const addAdminSchema = z.object({
  roomId: z.string(),
  member: z.string(),
});
export const memberActionSchema = z.object({
  roomId: z.string(),
  memberId: z.string().optional(),
  deleteGroup: z.boolean().optional(),
});
export const saveMessageSchema = z.object({
  name: z.string().optional(),
  recipientId: z.string().optional(),
  members: z.array(z.string()).optional(),
});

export const createPostSchema = z.object({
  content: z.string(),
  mediaIds: z.array(z.string()).max(5, "Vous pouvez ajouter jusqu'à 5 médias"),
  gradient: z.number().int().optional(),
});

export const updateUserProfileSchema = z.object({
  displayName: requiredString.optional(),
  bio: z
    .string()
    .max(1000, "La bio ne peut pas depasser 1000 caractères.")
    .optional(),
  birthday: z.date().optional(),
});

export type UpdateUserProfileValues = z.infer<typeof updateUserProfileSchema>;

export const updateGroupChatProfileSchema = z.object({
  id: requiredString,
  name: z.string().trim().optional(),
  description: z
    .string()
    .trim()
    .max(2000, "La description ne peut pas depasser 2000 caractères.")
    .optional(),
  groupAvatarUrl: z.string().trim().url().nullable().optional(),
  privilege: z.string().optional(),
});

export type UpdateGroupChatProfileValues = z.infer<
  typeof updateGroupChatProfileSchema
>;

export const createCommentSchema = z.object({
  content: requiredString
    .trim()
    .max(3000, "Le commentaire ne peut pas depasser 3000 caractères."),
});

export function groupManagment(
  io: Server<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, any>,
  socket: Socket<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, any>,
  {
    userId,
    username,
    displayName,
    avatarUrl,
  }: {
    userId: string;
    username: string;
    displayName: string;
    avatarUrl: string | null;
  },
) {
  // --- GESTION DE GROUPE VIA SOCKET ---

  // 1. Ajouter des membres
  socket.on(
    "group_add_members",
    async (
      input: { roomId: string; members: string[] },
      callback: (data: any) => void,
    ) => {
      try {
        const { roomId, members } = addMemberSchema.parse(input);

        if (!members?.length)
          throw new Error("select_at_least_one_user");

        const room = await prisma.room.findFirst({
          where: { id: roomId },
          include: { members: true },
        });
        if (!room || !room.isGroup) throw new Error("invalid_group");

        const existingMembers = room.members;
        if (existingMembers.length >= room.maxMembers)
          throw new Error("group_full");

        const newMembers = members.filter(
          (memberId) => !existingMembers.some((em) => em.userId === memberId),
        );

        // const validFollowers = await prisma.follow.findMany({
        //   where: {
        //     followerId: { in: newMembers },
        //     followingId: userId,
        //   },
        //   select: { followerId: true },
        // });

        // const validFollowerIds = new Set(
        //   validFollowers.map((item) => item.followerId),
        // );
        // const invalidMembers = newMembers.filter(
        //   (mid) => !validFollowerIds.has(mid),
        // );

        // if (invalidMembers.length > 0) {
        //   throw new Error(
        //     "Seuls les utilisateurs qui vous suivent peuvent être ajoutés au groupe.",
        //   );
        // }

        const newMembersCreated = await prisma.roomMember.createMany({
          data: newMembers.map((mid) => ({ userId: mid, roomId })),
        });

        if (!newMembersCreated) throw new Error("add_members_failed");

        const sentInfoMessages = await Promise.all(
          newMembers.map(async (memberId) => {
            const message = await prisma.message.create({
              data: {
                content: "add-" + memberId,
                senderId: userId,
                recipientId: memberId,
                type: "NEWMEMBER",
                roomId,
              },
              include: getMessageDataInclude(userId),
            });

            const activeMemberIds = room.members
              .filter((m) => !["OLD", "BANNED"].includes(m.type))
              .map((m) => {
                if (!m.userId) return;
                return m.userId;
              })
              .filter((uid) => uid !== memberId)
              .filter((uid): uid is string => uid !== null)
              .concat(newMembers);

            await Promise.all(
              activeMemberIds.map((mid) =>
                prisma.lastMessage.upsert({
                  where: { userId_roomId: { userId: mid, roomId } },
                  create: { userId: mid, messageId: message.id, roomId },
                  update: { messageId: message.id, createdAt: new Date() },
                }),
              ),
            );

            return message;
          }),
        );

        const updatedRoom = await prisma.room.findUnique({
          where: { id: roomId },
          include: getChatRoomDataInclude(),
        });

        io.to(roomId).emit("room_updated", updatedRoom);
        sentInfoMessages.forEach((msg) => {
          io.to(roomId).emit("receive_message", { newMessage: msg, roomId });
        });

        const allMembersToUpdate = (
          updatedRoom?.members
            .filter((m) => !["OLD", "BANNED"].includes(m.type))
            .map((m) => m.userId) || []
        ).filter((uid) => uid !== undefined) as string[];
        allMembersToUpdate.forEach(async (mid) => {
          const userRooms = await getFormattedRooms(mid, "");
          io.to(mid).emit("room_list_updated", userRooms);
          if (newMembers.includes(mid)) {
            io.to(mid).emit("added_to_group", updatedRoom);
          }
          // Emit updated room details
          try {
            const roomDetails = await handleGetRoomDetails({ roomId }, mid);
            io.to(mid).emit("room_details", roomDetails);
          } catch (error) {
            console.error("Error emitting room_details in group_add_members:", error);
          }
        });

        callback({ success: true, data: { roomId } });
      } catch (error: any) {
        console.error("Erreur group_add_members:", error);
        callback({ success: false, error: error.message || "Erreur serveur" });
      }
    },
  );

  // 1b. Rejoindre un groupe
  socket.on(
    "group_join",
    async (
      input: { roomId: string },
      callback: (data: any) => void,
    ) => {
      try {
        const { roomId } = input;
        if (!roomId) throw new Error("group_id_required");

        const room = await prisma.room.findFirst({
          where: { id: roomId },
          include: { members: true },
        });

        if (!room || !room.isGroup) throw new Error("invalid_group");

        // Vérification de l'expiration de l'invitation
        const invitation = await prisma.invitation.findFirst({
          where: { roomId },
          orderBy: { createdAt: "desc" },
        });

        if (invitation) {
          if (invitation.expiresAt && new Date(invitation.expiresAt) < new Date()) {
            await prisma.invitation.update({
              where: { id: invitation.id },
              data: { status: "EXPIRED" },
            });
            throw new Error("invalid_or_expired_invitation");
          }
          if (invitation.status === "DECLINED") {
            throw new Error("invitation_declined");
          }
          await prisma.invitation.update({
            where: { id: invitation.id },
            data: { status: "ACCEPTED" },
          });
        }

        const existingMember = room.members.find(m => m.userId === userId);
        if (existingMember && existingMember.type !== "OLD" && existingMember.type !== "BANNED") {
          return callback({ success: true, data: { roomId } }); // Déjà membre
        }

        if (room.members.filter(m => !["OLD", "BANNED"].includes(m.type)).length >= room.maxMembers) {
          throw new Error("group_full");
        }

        if (existingMember) {
          await prisma.roomMember.update({
            where: { roomId_userId: { roomId, userId } },
            data: { type: "MEMBER", joinedAt: new Date(), leftAt: null, kickedAt: null }
          });
        } else {
          await prisma.roomMember.create({
            data: { userId, roomId, type: "MEMBER" }
          });
        }

        const joinMsg = await prisma.message.create({
          data: {
            content: "joined",
            senderId: userId,
            recipientId: userId, // Marquer que c'est un auto-rejoint via invitation
            type: "NEWMEMBER",
            roomId,
          },
          include: getMessageDataInclude(userId),
        });

        const activeMemberIds = room.members
          .filter((m) => !["OLD", "BANNED"].includes(m.type))
          .map((m) => m.userId)
          .filter((uid): uid is string => uid !== null)
          .concat(userId);

        await Promise.all(
          activeMemberIds.map((mid) =>
            prisma.lastMessage.upsert({
              where: { userId_roomId: { userId: mid, roomId } },
              create: { userId: mid, messageId: joinMsg.id, roomId },
              update: { messageId: joinMsg.id, createdAt: new Date() },
            }),
          ),
        );

        const updatedRoom = await prisma.room.findUnique({
          where: { id: roomId },
          include: getChatRoomDataInclude(),
        });

        io.to(roomId).emit("room_updated", updatedRoom);
        io.to(roomId).emit("receive_message", { newMessage: joinMsg, roomId });

        activeMemberIds.forEach(async (mid) => {
          const userRooms = await getFormattedRooms(mid, "");
          io.to(mid).emit("room_list_updated", userRooms);
          try {
            const roomDetails = await handleGetRoomDetails({ roomId }, mid);
            io.to(mid).emit("room_details", roomDetails);
          } catch (error) {
            console.error("Error emitting room_details in group_join:", error);
          }
        });

        callback({ success: true, data: { roomId } });
      } catch (error: any) {
        console.error("Erreur group_join:", error);
        callback({ success: false, error: error.message || "Erreur serveur" });
      }
    }
  );

  socket.on(
    "decline_group_invitation",
    async (
      input: { roomId: string },
      callback: (data: any) => void,
    ) => {
      try {
        const { roomId } = input;
        if (!roomId) throw new Error("group_id_required");

        const invitation = await prisma.invitation.findFirst({
          where: { roomId },
          orderBy: { createdAt: "desc" },
        });

        if (invitation) {
          await prisma.invitation.update({
            where: { id: invitation.id },
            data: { status: "DECLINED" },
          });
        }
        callback({ success: true });
      } catch (error: any) {
        callback({ success: false, error: getSafeErrorMessage(error, "decline_group_invitation_failed") });
      }
    }
  );

  socket.on(
    "group_update",
    async (
      input: UpdateGroupChatProfileValues,
      callback: (data: any) => void,
    ) => {
      try {
        const { id: roomId, name, description, groupAvatarUrl, privilege: privilegeString } =
          updateGroupChatProfileSchema.parse(input);

        const privilege = privilegeString as (Privilege | undefined);

        const room = await prisma.room.findUnique({
          where: { id: roomId },
          include: { members: true },
        });

        if (!room || !room.isGroup) {
          throw new Error("group_not_found");
        }

        const member = await prisma.roomMember.findUnique({
          where: {
            roomId_userId: {
              roomId,
              userId,
            },
          },
        });

        if (!member || ["OLD", "BANNED"].includes(member.type)) {
          throw new Error("group_access_denied");
        }

        if (!["ADMIN", "OWNER"].includes(member.type)) {
          throw new Error("group_edit_permission_denied");
        }

        const updatedRoom = await prisma.room.update({
          where: { id: roomId },
          data: {
            ...(name !== undefined && { name }),
            ...(description !== undefined && { description }),
            ...(groupAvatarUrl !== undefined && { groupAvatarUrl }),
            ...(privilege !== undefined && { privilege }),
          },
          include: getChatRoomDataInclude(),
        });

        io.to(roomId).emit("room_updated", updatedRoom);

        const activeMemberIds = room.members
          .filter((m) => !["OLD", "BANNED"].includes(m.type))
          .map((m) => m.userId)
          .filter((uid): uid is string => !!uid);

        await Promise.all(
          activeMemberIds.map(async (mid) => {
            const userRooms = await getFormattedRooms(mid, "");
            io.to(mid).emit("room_list_updated", userRooms);
            try {
              const roomDetails = await handleGetRoomDetails({ roomId }, mid);
              io.to(mid).emit("room_details", roomDetails);
            } catch (error) {
              console.error(
                "Error emitting room_details in group_update:",
                error,
              );
            }
          }),
        );

        callback({ success: true, data: updatedRoom });
      } catch (error: any) {
        callback({ success: false, error: error.message || "Erreur serveur" });
      }
    },
  );

  // 2. Ajouter/Retirer Admin
  socket.on("group_add_admin", async (input, callback) => {
    try {
      const { roomId, member: targetId } = addAdminSchema.parse(input);

      const roomMember = await prisma.roomMember.findUnique({
        where: { roomId_userId: { roomId, userId: targetId } },
      });

      if (!roomMember || ["OLD", "BANNED"].includes(roomMember.type)) {
        throw new Error("invalid_member");
      }

      const newType = roomMember.type === "ADMIN" ? "MEMBER" : "ADMIN";
      const newRoomMember = await prisma.roomMember.update({
        where: { roomId_userId: { roomId, userId: targetId } },
        data: { type: newType },
      });

      io.to(roomId).emit("member_role_updated", {
        roomId,
        userId: targetId,
        newType,
      });

      callback({ success: true, data: { newRoomMember } });
    } catch (error: any) {
      callback({ success: false, error: error.message });
    }
  });

  // 3. Retirer un membre (Kick)
  socket.on("group_remove_member", async (input, callback) => {
    try {
      const { roomId, memberId: targetId } = memberActionSchema.parse(input);
      if (!targetId) throw new Error("invalid_member");

      const roomMember = await prisma.roomMember.findUnique({
        where: { roomId_userId: { roomId, userId: targetId } },
      });
      if (!roomMember || ["OLD", "BANNED"].includes(roomMember.type)) {
        throw new Error("member_already_left_or_invalid");
      }

      const removeMsg = await prisma.message.create({
        data: {
          content: "leave",
          roomId,
          type: "LEAVE",
          senderId: userId,
          recipientId: targetId,
        },
        include: getMessageDataInclude(userId),
      });

      const relevantUsers = [userId, targetId];
      await Promise.all(
        relevantUsers.map((uid) =>
          prisma.lastMessage.upsert({
            where: { userId_roomId: { userId: uid, roomId } },
            create: { userId: uid, roomId, messageId: removeMsg.id },
            update: { messageId: removeMsg.id, createdAt: new Date() },
          }),
        ),
      );
      await prisma.roomMember.update({
        where: { roomId_userId: { roomId, userId: targetId } },
        data: { type: "OLD", leftAt: new Date(), kickedAt: new Date() },
      });

      io.to(roomId).emit("receive_message", { newMessage: removeMsg, roomId });
      io.to(roomId).emit("member_removed", { roomId, userId: targetId });
      io.to(targetId).emit("member_removed", { roomId, userId: targetId });

      for (const uid of relevantUsers) {
        const userRooms = await getFormattedRooms(uid, "");
        io.to(uid).emit("room_list_updated", userRooms);
        // Emit updated room details
        try {
          const roomDetails = await handleGetRoomDetails({ roomId }, uid);
          io.to(uid).emit("room_details", roomDetails);
        } catch (error) {
          console.error("Error emitting room_details in group_remove_member:", error);
        }
      }

      callback({ success: true });
    } catch (error: any) {
      callback({ success: false, error: error.message });
    }
  });

  // 4. Bannir un membre
  socket.on("group_ban_member", async (input, callback) => {
    try {
      const { roomId, memberId: targetId } = memberActionSchema.parse(input);
      if (!targetId) throw new Error("invalid_member");

      await prisma.roomMember.update({
        where: { roomId_userId: { roomId, userId: targetId } },
        data: { type: "BANNED", leftAt: new Date() },
      });

      const banMsg = await prisma.message.create({
        data: {
          content: "ban",
          roomId,
          type: "BAN",
          senderId: userId,
          recipientId: targetId,
        },
        include: getMessageDataInclude(userId),
      });

      const relevantUsers = [userId, targetId];
      await Promise.all(
        relevantUsers.map((uid) =>
          prisma.lastMessage.upsert({
            where: { userId_roomId: { userId: uid, roomId } },
            create: { userId: uid, roomId, messageId: banMsg.id },
            update: { messageId: banMsg.id, createdAt: new Date() },
          }),
        ),
      );

      io.to(roomId).emit("member_banned", { roomId, userId: targetId });
      io.to(targetId).emit("member_banned", { roomId, userId: targetId });
      io.to(roomId).emit("receive_message", { newMessage: banMsg, roomId });

      for (const uid of relevantUsers) {
        const userRooms = await getFormattedRooms(uid, "");
        io.to(uid).emit("room_list_updated", userRooms);
        // Emit updated room details
        try {
          const roomDetails = await handleGetRoomDetails({ roomId }, uid);
          io.to(uid).emit("room_details", roomDetails);
        } catch (error) {
          console.error("Error emitting room_details in group_ban_member:", error);
        }
      }

      callback({ success: true });
    } catch (error: any) {
      callback({ success: false, error: error.message });
    }
  });

  // 5. Quitter le groupe (Volontaire)
  socket.on("group_leave", async (input, callback) => {
    try {
      const { roomId, deleteGroup } = memberActionSchema.parse(input);

      const room = await prisma.room.findUnique({
        where: { id: roomId },
        include: { members: true },
      });

      if (!room) throw new Error("group_not_found");

      const roomMember = room.members.find((m) => m.userId === userId);
      if (!roomMember) throw new Error("not_a_group_member");

      let groupDeleted = false;

      if (roomMember.type === "OWNER") {
        const activeMembers = room.members.filter(
          (m) => !["OLD", "BANNED"].includes(m.type),
        );

        if (activeMembers.length === 1 || deleteGroup) {
          await prisma.room.delete({ where: { id: roomId } });
          groupDeleted = true;
        } else {
          const nextOwner = activeMembers
            .filter((m) => m.userId !== userId)
            .sort((a, b) => a.joinedAt.getTime() - b.joinedAt.getTime())[0];

          if (nextOwner) {
            await prisma.roomMember.update({
              where: {
                roomId_userId: { roomId, userId: nextOwner.userId || "" },
              },
              data: { type: "OWNER" },
            });
            io.to(roomId).emit("member_role_updated", {
              roomId,
              userId: nextOwner.userId,
              newType: "OWNER",
            });
          }
        }
      }

      if (groupDeleted) {
        io.to(roomId).emit("room_deleted", { roomId });
        const userRooms = await getFormattedRooms(userId, username);
        io.to(userId).emit("room_list_updated", userRooms);
      } else {
        const leaveMsg = await prisma.message.create({
          data: {
            content: "leave",
            roomId,
            type: "LEAVE",
            recipientId: userId,
          },
          include: getMessageDataInclude(userId),
        });
        await prisma.roomMember.update({
          where: { roomId_userId: { roomId, userId } },
          data: { type: "OLD", leftAt: new Date() },
        });

        const activeMemberIds = room.members
          .filter((m) => !["OLD", "BANNED"].includes(m.type))
          .map((m) => m.userId)
          .filter((uid): uid is string => uid !== null);

        await Promise.all(
          activeMemberIds.map((uid) =>
            prisma.lastMessage.upsert({
              where: { userId_roomId: { userId: uid, roomId } },
              create: { userId: uid, roomId, messageId: leaveMsg.id },
              update: { messageId: leaveMsg.id, createdAt: new Date() },
            }),
          ),
        );

        io.to(roomId).emit("member_left", { roomId, userId });
        io.to(roomId).emit("receive_message", { newMessage: leaveMsg, roomId });

        activeMemberIds.forEach(async (uid) => {
          const userRooms = await getFormattedRooms(uid, "");
          io.to(uid).emit("room_list_updated", userRooms);
          // Emit updated room details
          try {
            const roomDetails = await handleGetRoomDetails({ roomId }, uid);
            io.to(uid).emit("room_details", roomDetails);
          } catch (error) {
            console.error("Error emitting room_details in group_leave:", error);
          }
        });
      }

      callback({ success: true });
    } catch (error: any) {
      callback({ success: false, error: error.message });
    }
  });

  // 6. Restaurer un membre
  socket.on("group_restore_member", async (input, callback) => {
    try {
      const { roomId, memberId: targetId } = memberActionSchema.parse(input);
      if (!targetId) throw new Error("invalid_member");

      await prisma.roomMember.update({
        where: { roomId_userId: { roomId, userId: targetId } },
        data: { type: "MEMBER", leftAt: null },
      });

      const msg = await prisma.message.create({
        data: {
          content: "add-" + targetId,
          senderId: userId,
          recipientId: targetId,
          type: "NEWMEMBER",
          roomId,
        },
        include: getMessageDataInclude(userId),
      });

      const room = await prisma.room.findUnique({
        where: { id: roomId },
        include: { members: true },
      });
      const activeMemberIds = (
        room?.members
          .filter((m) => !["OLD", "BANNED"].includes(m.type))
          .map((m) => m.userId) || []
      ).filter((uid): uid is string => uid !== null);

      await Promise.all(
        activeMemberIds.map((uid) =>
          prisma.lastMessage.upsert({
            where: { userId_roomId: { userId: uid, roomId } },
            create: { userId: uid, roomId, messageId: msg.id },
            update: { messageId: msg.id, createdAt: new Date() },
          }),
        ),
      );

      io.to(roomId).emit("member_restored", { roomId, userId: targetId });
      io.to(roomId).emit("receive_message", { newMessage: msg, roomId });

      activeMemberIds.forEach(async (uid) => {
        const userRooms = await getFormattedRooms(uid, "");
        io.to(uid).emit("room_list_updated", userRooms);
        // Emit updated room details
        try {
          const roomDetails = await handleGetRoomDetails({ roomId }, uid);
          io.to(uid).emit("room_details", roomDetails);
        } catch (error) {
          console.error("Error emitting room_details in group_restore_member:", error);
        }
      });

      callback({ success: true });
    } catch (error: any) {
      callback({ success: false, error: error.message });
    }
  });
}