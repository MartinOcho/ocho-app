import { Request, Response } from "express";
import prisma from "./prisma";
import {
  ApiResponse,
  getUserDataSelect,
  User,
  UserData,
  VerifiedUser,
} from "./types";
import { checkVerification, getCurrentUser } from "./auth";
import { updateEmailSchema, updatePrivacySchema } from "./validation";
import { sendDataExportEmail } from "./email";
import { Prisma } from "@prisma/client";

const DATA_EXPORT_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

export async function getUserProfile(req: Request, res: Response) {
  const { userId } = <{ userId: string }>req.params;
  try {
    const { user: loggedUser } = await getCurrentUser(req.headers);
    const loggedUserId = loggedUser?.id;

    if (!userId) {
      return res.json({
        success: false,
        message: "User ID is required",
        name: "no_id",
      });
    }

    const user = (await prisma.user.findFirst({
      where: {
        OR: [{ id: userId }, { username: userId }],
      },
      select: getUserDataSelect(loggedUserId || ""),
    })) as UserData | undefined;

    if (!user) {
      return res.json({
        success: false,
        message: "User not found",
        name: "user_not_found",
      });
    }

    // Check visibility
    if (user.id !== loggedUserId) {
      if (user.profileVisibility === "PRIVATE") {
        return res.json({
          success: false,
          message: "This profile is private",
          name: "private_profile",
        });
      }
      if (user.profileVisibility === "FOLLOWERS") {
        const isFollowingCheck = loggedUserId
          ? await prisma.follow.findFirst({
              where: {
                followerId: loggedUserId,
                followingId: user.id,
              },
            })
          : null;

        if (!isFollowingCheck) {
          return res.json({
            success: false,
            message: "This profile is only visible to followers",
            name: "followers_only",
          });
        }
      }
    }

    const verified = checkVerification(user);
    const isFollowing = loggedUserId
      ? user.followers?.some((follower) => follower.followerId === loggedUserId)
      : false;

    const finalUser: User = {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      avatarUrl: user.avatarUrl || undefined,
      bio: user.bio || undefined,
      verified,
      createdAt: user.createdAt.getTime(),
      lastSeen: user.lastSeen.getTime(),
      followersCount: user._count.followers,
      postsCount: user._count.posts,
      isFollowing,
    };

    return res.json({
      success: true,
      message: "User retrieved successfully",
      data: finalUser,
    });
  } catch (error: unknown) {
    console.error(error);
    return res.json({
      success: false,
      message: "An unexpected error occurred",
      name: "unknown",
    });
  }
}

export async function createProfileShare(req: Request, res: Response) {
  const { userId } = <{ userId: string }>req.params;
  try {
    const { user: sharer } = await getCurrentUser(req.headers);
    if (!sharer) {
      return res.status(401).json({
        success: false,
        message: "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    const user = await prisma.user.findFirst({
      where: {
        username: { equals: userId, mode: "insensitive" },
        profileVisibility: "PUBLIC",
      },
      select: { id: true },
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "Profile not found",
        name: "not_found",
      });
    }

    const share = await prisma.share.upsert({
      where: {
        userId_profileId: {
          userId: sharer.id,
          profileId: user.id,
        },
      },
      create: {
        contentType: "PROFILE",
        userId: sharer.id,
        profileId: user.id,
      },
      update: {},
      select: { id: true },
    });

    return res.json({
      success: true,
      data: { shareId: share.id },
    });
  } catch (error) {
    console.error("Error creating profile share:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to create share",
    });
  }
}

export async function updateUserProfile(req: Request, res: Response) {
  const { userId } = req.params;
  try {
    const { user: loggedUser, message } = await getCurrentUser(req.headers);
    if (!loggedUser) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    if (loggedUser.id !== userId && loggedUser.username !== userId) {
      return res.json({
        success: false,
        message: "You can only update your own profile.",
        name: "forbidden",
        data: null,
      });
    }

    const { displayName, bio, avatarUrl, avatarId, roomId } = req.body as {
      displayName?: string;
      bio?: string;
      avatarUrl?: string;
      avatarId?: string;
      roomId?: string;
    };

    let updateData: Prisma.UserUpdateInput = {
      displayName: displayName ?? loggedUser.displayName,
      bio: bio ?? loggedUser.bio,
    };

    if (roomId) {
      const room = await prisma.room.findUnique({
        where: { id: roomId },
        include: {
          members: {
            where: { userId: loggedUser.id },
            select: { type: true },
          },
        },
      });

      if (!room || !room.isGroup) {
        return res.json({
          success: false,
          message: "Group not found or not a group.",
          name: "group_not_found",
        });
      }

      const member = room.members[0];
      if (!member || !["ADMIN", "OWNER"].includes(member.type)) {
        return res.json({
          success: false,
          message: "Insufficient permissions to update group avatar.",
          name: "forbidden",
        });
      }

      await prisma.room.update({
        where: { id: roomId },
        data: { groupAvatarUrl: avatarUrl },
      });

      if (avatarId) {
        await prisma.userAvatar.deleteMany({
          where: { id: avatarId, userId: loggedUser.id },
        });
      }

      return res.json({
        success: true,
        message: "Group avatar updated successfully",
        data: null,
      });
    } else {
      if (avatarUrl !== undefined) {
        updateData.avatarUrl = avatarUrl;
      }

      if (avatarId) {
        await prisma.userAvatar.deleteMany({
          where: { id: avatarId, userId: loggedUser.id },
        });
      }
    }

    const updatedUser = (await prisma.user.update({
      where: { id: loggedUser.id },
      data: updateData,
      select: {
        id: true,
        username: true,
        displayName: true,
        avatarUrl: true,
        bio: true,
        createdAt: true,
        lastSeen: true,
        verified: {
          select: {
            type: true,
            expiresAt: true,
          },
        },
        followers: {
          where: { followerId: loggedUser.id },
          select: { followerId: true },
        },
        _count: {
          select: {
            followers: true,
            posts: true,
          },
        },
      },
    })) as UserData;

    const verified = await checkVerification(updatedUser);
    const isFollowing = updatedUser.followers.some(
      (follower) => follower.followerId === loggedUser.id,
    );

    const finalUser: User = {
      id: updatedUser.id,
      username: updatedUser.username,
      displayName: updatedUser.displayName,
      avatarUrl: updatedUser.avatarUrl || undefined,
      bio: updatedUser.bio || undefined,
      verified,
      createdAt: updatedUser.createdAt.getTime(),
      lastSeen: updatedUser.lastSeen.getTime(),
      followersCount: updatedUser._count.followers,
      postsCount: updatedUser._count.posts,
      isFollowing,
    };

    return res.json({
      success: true,
      message: "Profile updated successfully",
      data: finalUser,
    });
  } catch (error: unknown) {
    console.error(error);
    return res.json({
      success: false,
      message: "An unexpected error occurred",
      name: "unknown",
    });
  }
}

export async function toggleFollow(req: Request, res: Response) {
  const { userId } = <{ userId: string }>req.params;
  try {
    const { user: loggedUser, message } = await getCurrentUser(req.headers);
    if (!loggedUser) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    if (!userId) {
      return res.json({
        success: false,
        message: "User ID is required",
        name: "no_id",
      });
    }

    const user = (await prisma.user.findFirst({
      where: {
        OR: [{ id: userId }, { username: userId }],
      },
      select: {
        id: true,
        username: true,
        displayName: true,
        avatarUrl: true,
        bio: true,
        createdAt: true,
        lastSeen: true,
        verified: {
          select: {
            type: true,
            expiresAt: true,
          },
        },
        followers: {
          where: { followerId: loggedUser.id },
          select: { followerId: true },
        },
        _count: {
          select: {
            followers: true,
            posts: true,
          },
        },
      },
    })) as UserData | undefined;

    if (!user) {
      return res.json({
        success: false,
        message: "User not found",
        name: "user_not_found",
      });
    }

    const userIsCurrentUser = loggedUser.id === user.id;
    if (userIsCurrentUser) {
      return res.json({
        success: true,
        message: "You can't follow yourself",
        data: user,
      });
    }

    const verified = await checkVerification(user);

    let isFollowing = user.followers.some(
      (follower) => follower.followerId === loggedUser.id,
    );

    if (isFollowing) {
      await prisma.$transaction([
        prisma.follow.deleteMany({
          where: {
            followerId: loggedUser.id,
            followingId: user.id,
          },
        }),
        prisma.notification.deleteMany({
          where: {
            issuerId: loggedUser.id,
            recipientId: user.id,
            type: "FOLLOW",
          },
        }),
      ]);
    } else {
      await prisma.$transaction([
        prisma.follow.create({
          data: {
            followerId: loggedUser.id,
            followingId: user.id,
          },
        }),
        prisma.notification.create({
          data: {
            issuerId: loggedUser.id,
            recipientId: user.id,
            type: "FOLLOW",
          },
        }),
      ]);
    }

    const updatedUser = (await prisma.user.findUnique({
      where: { id: user.id },
      select: {
        id: true,
        username: true,
        displayName: true,
        avatarUrl: true,
        bio: true,
        createdAt: true,
        lastSeen: true,
        verified: {
          select: {
            type: true,
            expiresAt: true,
          },
        },
        followers: {
          where: { followerId: loggedUser.id },
          select: { followerId: true },
        },
        _count: {
          select: {
            followers: true,
            posts: true,
          },
        },
      },
    })) as UserData | null;

    if (!updatedUser) {
      return res.json({
        success: false,
        message: "User not found after update",
        name: "user_not_found",
      });
    }

    isFollowing = updatedUser.followers.some(
      (follower) => follower.followerId === loggedUser.id,
    );

    const finalUser: User = {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      avatarUrl: user.avatarUrl || undefined,
      bio: user.bio || undefined,
      verified,
      createdAt: user.createdAt.getTime(),
      lastSeen: user.lastSeen.getTime(),
      followersCount: updatedUser._count.followers,
      postsCount: updatedUser._count.posts,
      isFollowing,
    };

    return res.json({
      success: true,
      message: "User follow status updated",
      data: finalUser,
    });
  } catch (error: unknown) {
    console.error(error);
    return res.json({
      success: false,
      message: "An unexpected error occurred",
      name: "unknown",
    });
  }
}

export async function getSuggestedUsers(req: Request, res: Response) {
  try {
    const { user: loggedUser, message } = await getCurrentUser(req.headers);
    if (!loggedUser) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      } as ApiResponse<null>);
    }

    const excludeRoomId = (req.query.excludeRoomId as string) || undefined;

    // Exécuter la requête Prisma pour trouver les utilisateurs à suggérer
    const usersToFollow = await prisma.user.findMany({
      where: {
        AND: [
          {
            NOT: {
              id: loggedUser.id,
            },
          },
          {
            followers: {
              none: {
                followerId: loggedUser.id,
              },
            },
          },
          ...(excludeRoomId
            ? [
                {
                  rooms: {
                    none: {
                      roomId: excludeRoomId,
                      leftAt: null,
                      kickedAt: null,
                    },
                  },
                },
              ]
            : []),
        ],
      },
      select: getUserDataSelect(loggedUser.id),
      orderBy: {
        followers: {
          _count: "desc",
        },
      },
      take: 5,
    });

    // Mapper les résultats pour correspondre à la structure de données attendue par le client
    const suggestedUsers = usersToFollow.map((user: UserData) => {
      const userVerifiedData = user.verified?.[0];
      const expiresAt = userVerifiedData?.expiresAt?.getTime() || null;
      const canExpire = !!(expiresAt || null);

      const expired =
        canExpire && expiresAt ? new Date().getTime() < expiresAt : false;

      const isVerified = !!userVerifiedData && !expired;

      const verified: VerifiedUser = {
        verified: isVerified,
        type: userVerifiedData?.type,
        expiresAt,
      };

      let isFollowing = user.followers.some(
        (follower) => follower.followerId === loggedUser.id,
      );

      return {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl || undefined,
        bio: user.bio || undefined,
        verified,
        createdAt: user.createdAt.getTime(),
        lastSeen: user.lastSeen.getTime(),
        followersCount: user?._count.followers || 0,
        postsCount: user?._count.posts || 0,
        isFollowing,
      };
    });

    return res.json({
      success: true,
      message: "Suggested users fetched successfully",
      data: suggestedUsers,
    } as ApiResponse<User[]>);
  } catch (error) {
    console.error(error);
    return res.json({
      success: false,
      message: "An unexpected error occurred",
      name: "unknown",
      data: null,
    } as ApiResponse<null>);
  }
}

export async function validateUser(
  req: Request,
  res: Response,
): Promise<{ userData: UserData | null; user: User | null }> {
  const { user: loggedInUser, message } = await getCurrentUser(req.headers);
  if (!loggedInUser) {
    res.json({
      success: false,
      message: message || "Utilisateur non authentifié.",
      name: "invalid_session",
    } as ApiResponse<null>);
    return { userData: null, user: null };
  }

  const user = await prisma.user.findFirst({
    where: {
      id: loggedInUser.id,
    },
    select: getUserDataSelect(loggedInUser.id, loggedInUser.username),
  });

  if (!user) {
    res.json({
      success: false,
      message: message || "Utilisateur non authentifié.",
      name: "invalid_session",
    } as ApiResponse<null>);
    return { userData: null, user: null };
  }
  return { userData: user, user: loggedInUser };
}

// Fonctions pour les paramètres utilisateur

export async function getUserSettings(req: Request, res: Response) {
  try {
    const { user: loggedUser, message } = await getCurrentUser(req.headers);
    if (!loggedUser) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    // Récupérer les informations de base de l'utilisateur
    const user = await prisma.user.findUnique({
      where: { id: loggedUser.id },
      select: {
        ...getUserDataSelect(loggedUser.id),
        email: true,
        birthday: true,
        lastUsernameChange: true,
        onlineStatusVisibility: true,
      },
    });

    if (!user) {
      return res.json({
        success: false,
        message: "User not found",
        name: "user_not_found",
      });
    }

    const settings = {
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        email: user.email,
        birthday: user.birthday?.toISOString(),
        bio: user.bio,
        avatarUrl: user.avatarUrl,
        createdAt: user.createdAt.toISOString(),
        lastUsernameChange: user.lastUsernameChange?.toISOString(),
      },
      privacy: {
        PROFILE_VISIBILITY: user.profileVisibility,
        MESSAGE_PRIVACY: user.messagePrivacy,
        ONLINE_STATUS_VISIBILITY:
          user.onlineStatusVisibility === "NO_ONE"
            ? "NOBODY"
            : user.onlineStatusVisibility ||
              (user.showOnlineStatus ? "EVERYONE" : "NOBODY"),
      },
    };

    return res.json({
      success: true,
      message: "Settings retrieved successfully",
      data: settings,
    });
  } catch (error: unknown) {
    console.error(error);
    return res.json({
      success: false,
      message: "An unexpected error occurred",
      name: "unknown",
    });
  }
}

export async function updateUserPrivacy(req: Request, res: Response) {
  try {
    const { user: loggedUser, message } = await getCurrentUser(req.headers);
    if (!loggedUser) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    const parsed = updatePrivacySchema.safeParse(req.body);

    if (!parsed.success) {
      return res.json({
        success: false,
        message: "Invalid privacy type or value",
        name: "invalid_type",
      });
    }

    const { type, value } = parsed.data;
    const updateData: Prisma.UserUpdateInput = {};

    switch (type) {
      case "PROFILE_VISIBILITY":
        updateData.profileVisibility = value;
        break;
      case "MESSAGE_PRIVACY":
        updateData.messagePrivacy = value;
        break;
      case "ONLINE_STATUS_VISIBILITY": {
        const rawVal = value as string;
        const mappedValue =
          rawVal === "NOBODY" || rawVal === "NO_ONE" || rawVal === "false"
            ? "NO_ONE"
            : rawVal === "FOLLOWERS"
              ? "FOLLOWERS"
              : "EVERYONE";
        updateData.onlineStatusVisibility = mappedValue;
        updateData.showOnlineStatus = mappedValue !== "NO_ONE";
        break;
      }
    }

    await prisma.user.update({
      where: { id: loggedUser.id },
      data: updateData,
    });

    const normalizedValue =
      type === "ONLINE_STATUS_VISIBILITY"
        ? updateData.onlineStatusVisibility === "NO_ONE"
          ? "NOBODY"
          : updateData.onlineStatusVisibility
        : value;

    return res.json({
      success: true,
      message: "Privacy setting updated successfully",
      data: { type, value: normalizedValue },
    });
  } catch (error: unknown) {
    console.error(error);
    return res.json({
      success: false,
      message: "An unexpected error occurred",
      name: "unknown",
    });
  }
}

export async function updateUserBirthday(req: Request, res: Response) {
  try {
    const { user: loggedUser, message } = await getCurrentUser(req.headers);
    if (!loggedUser) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    const { birthday } = req.body;

    if (!birthday) {
      return res.json({
        success: false,
        message: "Birthday is required",
        name: "missing_birthday",
      });
    }

    const birthdayDate = new Date(birthday);
    if (isNaN(birthdayDate.getTime())) {
      return res.json({
        success: false,
        message: "Invalid birthday format",
        name: "invalid_birthday",
      });
    }

    // Vérifier l'âge minimum (13 ans)
    const today = new Date();
    let age = today.getFullYear() - birthdayDate.getFullYear();
    const monthDiff = today.getMonth() - birthdayDate.getMonth();
    if (
      monthDiff < 0 ||
      (monthDiff === 0 && today.getDate() < birthdayDate.getDate())
    ) {
      age--;
    }

    if (age < 13) {
      return res.json({
        success: false,
        message: "You must be at least 13 years old",
        name: "too_young",
      });
    }

    await prisma.user.update({
      where: { id: loggedUser.id },
      data: { birthday: birthdayDate },
    });

    return res.json({
      success: true,
      message: "Birthday updated successfully",
      data: { birthday: birthdayDate.toISOString() },
    });
  } catch (error: unknown) {
    console.error(error);
    return res.json({
      success: false,
      message: "An unexpected error occurred",
      name: "unknown",
    });
  }
}

export async function updateUsername(req: Request, res: Response) {
  try {
    const { user: loggedUser, message } = await getCurrentUser(req.headers);
    if (!loggedUser) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    const { username } = req.body;

    if (!username) {
      return res.json({
        success: false,
        message: "Username is required",
        name: "missing_username",
      });
    }

    // Validation du nom d'utilisateur
    const usernameRegex = /^[a-zA-Z0-9_]+$/;
    if (
      !usernameRegex.test(username) ||
      username.length < 3 ||
      username.length > 20
    ) {
      return res.json({
        success: false,
        message:
          "Username must be 3-20 characters long and contain only letters, numbers, and underscores",
        name: "invalid_username",
      });
    }

    // Vérifier si le nom d'utilisateur est déjà pris (insensible à la casse)
    const existingUser = await prisma.user.findFirst({
      where: { username: { equals: username, mode: "insensitive" } },
    });

    if (existingUser && existingUser.id !== loggedUser.id) {
      return res.json({
        success: false,
        message: "Username is already taken",
        name: "username_taken",
      });
    }

    // Vérifier la dernière modification (cooldown de 30 jours)
    const userRecord = await prisma.user.findUnique({
      where: { id: loggedUser.id },
      select: { lastUsernameChange: true },
    });

    const lastChange = userRecord?.lastUsernameChange;
    if (lastChange) {
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
      if (lastChange > thirtyDaysAgo) {
        return res.json({
          success: false,
          message: "You can only change your username once every 30 days",
          name: "cooldown_active",
        });
      }
    }

    await prisma.user.update({
      where: { id: loggedUser.id },
      data: {
        username,
        lastUsernameChange: new Date(),
      },
    });

    return res.json({
      success: true,
      message: "Username updated successfully",
      data: { username },
    });
  } catch (error: unknown) {
    console.error(error);
    return res.json({
      success: false,
      message: "An unexpected error occurred",
      name: "unknown",
    });
  }
}

export async function updateEmail(req: Request, res: Response) {
  try {
    const { user: loggedUser, message } = await getCurrentUser(req.headers);
    if (!loggedUser) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    const { email } = req.body;

    if (!email) {
      return res.json({
        success: false,
        message: "Adresse email requise",
        name: "missing_email",
      });
    }

    const parsed = updateEmailSchema.safeParse({ email });
    if (!parsed.success) {
      return res.json({
        success: false,
        message: "Format d'adresse email invalide",
        name: "invalid_email",
      });
    }

    const validatedEmail = parsed.data.email;

    const existingUser = await prisma.user.findFirst({
      where: { email: { equals: validatedEmail, mode: "insensitive" } },
    });

    if (existingUser && existingUser.id !== loggedUser.id) {
      return res.json({
        success: false,
        message: "Cette adresse email est déjà utilisée",
        name: "email_taken",
      });
    }

    await prisma.user.update({
      where: { id: loggedUser.id },
      data: { email: validatedEmail },
    });

    return res.json({
      success: true,
      data: { email: validatedEmail },
      message: "Adresse email mise à jour avec succès",
    });
  } catch (error: unknown) {
    console.error("Error updating email:", error);
    return res.json({
      success: false,
      message: "An unexpected error occurred",
      name: "unknown",
    });
  }
}

export async function exportUserData(req: Request, res: Response) {
  try {
    const { user: loggedUser, message } = await getCurrentUser(req.headers);
    if (!loggedUser) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    const account = await prisma.user.findUnique({
      where: { id: loggedUser.id },
      select: { email: true },
    });

    if (!account) {
      return res.status(404).json({
        success: false,
        message: "User not found",
        name: "user_not_found",
      });
    }

    if (!account.email) {
      return res.json({
        success: false,
        message: "Aucune adresse email associée à votre compte.",
        name: "missing_email",
      });
    }

    const now = new Date();
    const cutoff = new Date(now.getTime() - DATA_EXPORT_COOLDOWN_MS);
    const reservation = await prisma.user.updateMany({
      where: {
        id: loggedUser.id,
        OR: [
          { lastDataExportRequestedAt: null },
          { lastDataExportRequestedAt: { lte: cutoff } },
        ],
      },
      data: { lastDataExportRequestedAt: now },
    });

    if (reservation.count === 0) {
      const latestRequest = await prisma.user.findUnique({
        where: { id: loggedUser.id },
        select: { lastDataExportRequestedAt: true },
      });

      if (!latestRequest?.lastDataExportRequestedAt) {
        throw new Error("Unable to retrieve the last data export request time.");
      }

      const retryAfterSeconds = Math.max(
        1,
        Math.ceil(
          (latestRequest.lastDataExportRequestedAt.getTime() +
            DATA_EXPORT_COOLDOWN_MS -
            now.getTime()) /
            1000,
        ),
      );

      return res
        .set("Retry-After", String(retryAfterSeconds))
        .status(429)
        .json({
          success: false,
          message: "Une demande d'export par e-mail est autorisée tous les 7 jours.",
          name: "export_rate_limited",
          retryAfterSeconds,
        });
    }

    // Récupérer toutes les données de l'utilisateur
    const userData = await prisma.user.findUnique({
      where: { id: loggedUser.id },
      include: {
        posts: {
          include: {
            likes: true,
            comments: true,
            bookmarks: true,
          },
        },
        comments: true,
        likes: true,
        bookmarks: true,
        followers: true,
        following: true,
      },
    });

    if (!userData) {
      return res.json({
        success: false,
        message: "User not found",
        name: "user_not_found",
      });
    }

    // Formater les données pour l'export
    const exportData = {
      user: {
        id: userData.id,
        username: userData.username,
        displayName: userData.displayName,
        email: userData.email,
        birthday: userData.birthday?.toISOString(),
        bio: userData.bio,
        avatarUrl: userData.avatarUrl,
        createdAt: userData.createdAt.toISOString(),
        lastSeen: userData.lastSeen.toISOString(),
      },
      posts: userData.posts.map((post) => ({
        id: post.id,
        content: post.content,
        createdAt: post.createdAt.toISOString(),
        likesCount: post.likes.length,
        commentsCount: post.comments.length,
        bookmarksCount: post.bookmarks.length,
      })),
      comments: userData.comments.map((comment) => ({
        id: comment.id,
        content: comment.content,
        createdAt: comment.createdAt.toISOString(),
        postId: comment.postId,
      })),
      likes: userData.likes.map((like) => ({
        postId: like.postId,
      })),
      bookmarks: userData.bookmarks.map((bookmark) => ({
        postId: bookmark.postId,
      })),
      followers: userData.followers.map((follow) => ({
        followerId: follow.followerId,
      })),
      following: userData.following.map((follow) => ({
        followingId: follow.followingId,
      })),
      exportDate: new Date().toISOString(),
    };

    await sendDataExportEmail({
      to: account.email,
      username: userData.username,
      displayName: userData.displayName,
      exportData,
    });

    return res.json({
      success: true,
      message: `Vos données ont été envoyées à ${account.email}`,
      data: exportData,
    });
  } catch (error: unknown) {
    console.error(error);
    return res.json({
      success: false,
      message: "An unexpected error occurred",
      name: "unknown",
    });
  }
}

export async function disableUserAccount(req: Request, res: Response) {
  try {
    const { user: loggedUser, message } = await getCurrentUser(req.headers);
    if (!loggedUser) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    await prisma.user.update({
      where: { id: loggedUser.id },
      data: { profileVisibility: "PRIVATE" },
    });

    return res.json({
      success: true,
      message: "Votre compte a été passé en privé.",
      data: null,
    });
  } catch (error: unknown) {
    console.error(error);
    return res.json({
      success: false,
      message: "An unexpected error occurred",
      name: "unknown",
    });
  }
}

export async function deleteUserAccount(req: Request, res: Response) {
  try {
    const { user: loggedUser, message } = await getCurrentUser(req.headers);
    if (!loggedUser) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    const { confirmation } = req.body;

    if (confirmation !== "DELETE") {
      return res.json({
        success: false,
        message: "Please type 'DELETE' to confirm account deletion",
        name: "confirmation_required",
      });
    }

    // Supprimer le compte utilisateur (cette opération est irréversible)
    await prisma.user.delete({
      where: { id: loggedUser.id },
    });

    return res.json({
      success: true,
      message: "Account deleted successfully",
      data: null,
    });
  } catch (error: unknown) {
    console.error(error);
    return res.json({
      success: false,
      message: "An unexpected error occurred",
      name: "unknown",
    });
  }
}
